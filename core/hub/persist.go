package hub

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

// Persistence: every KV key under a core prefix, plus every key under a known extension's own id prefix, is
// written to data/state.json, at most once per SaveEvery, and flushed on a clean shutdown. Extensions opt
// momentary keys out with the manifest's "ephemeral" list. A KV watcher keeps `stored` (the file's content)
// current; it also keeps saved keys of an extension that is disabled or no longer present (its registration is
// never removed), so nothing is lost by turning an extension off.
//
// keymap is the operator's key overrides (an action id → combos map). It was config.shortcuts before; Load migrates
// the old key so an existing studio keeps its shortcuts.

// channel.<ext>.<id> are the channels operators create (media channels, OGraf renderers, DMX universes): user
// configuration, so they persist like config.
var corePersist = []string{"layout.", "config.", "channel.", "timer.", "keymap"}

// droppedKeys are persisted keys of removed features (the studio-wide tally, the lyrics setlist pointer);
// droppedPrefixes whole namespaces nothing owns any more (the OSCQuery bridge's node records). Load deletes them.
var droppedKeys = []string{"timer.tally", "lyrics.activeSetlist"}
var droppedPrefixes = []string{"oscquery."}

// Renamed extensions keep their saved state: scripture → bible, dmx-lighting → dmx. The keymap's action ids and
// open-panel ids move with them. A key that already exists under the new name wins; the old one is dropped.
var renamedPrefixes = [][2]string{
	{"scripture.", "bible."},
	{"dmx-lighting.", "dmx."},
}

var renamedKeys = map[string]string{
	"config.extensions.scripture":    "config.ext.bible",
	"config.extensions.dmx-lighting": "config.ext.dmx",
	"config.scripture.targets":       "config.bible.targets",
}

// The settings prefix itself was renamed with the folder (extensions → ext), so every persisted key under it
// moves too.
//
// The core namespaces are singular (layout.<id>, channel.<ext>.<id>), so the persisted layouts and instances move.
var renamedCollections = [][2]string{
	{"config.extensions.", "config.ext."},
	{"layouts.", "layout."},
	{"instances.", "channel."},
}

var renamedActionPrefixes = [][2]string{
	{"scripture.", "bible."},
	{"dmx-lighting.", "dmx."},
	{"open.scripture/", "open.bible/"},
	{"open.dmx-lighting/", "open.dmx/"},
}

func renamedKey(key string) string {
	if next, ok := renamedKeys[key]; ok {
		return next
	}
	for _, p := range renamedCollections {
		if strings.HasPrefix(key, p[0]) {
			return p[1] + strings.TrimPrefix(key, p[0])
		}
	}
	for _, p := range renamedPrefixes {
		if strings.HasPrefix(key, p[0]) {
			return p[1] + strings.TrimPrefix(key, p[0])
		}
	}
	return key
}

func renamedAction(id string) string {
	for _, p := range renamedActionPrefixes {
		if strings.HasPrefix(id, p[0]) {
			return p[1] + strings.TrimPrefix(id, p[0])
		}
	}
	return id
}

func migrateKeymap(raw json.RawMessage) json.RawMessage {
	var ids map[string]json.RawMessage
	if json.Unmarshal(raw, &ids) != nil || len(ids) == 0 {
		return raw
	}
	out := make(map[string]json.RawMessage, len(ids))
	for id, combos := range ids {
		out[id] = combos
	}
	changed := false
	for id, combos := range ids {
		next := renamedAction(id)
		if next == id {
			continue
		}
		changed = true
		if _, exists := out[next]; !exists {
			out[next] = combos
		}
		delete(out, id)
	}
	if !changed {
		return raw
	}
	b, err := json.Marshal(out)
	if err != nil {
		return raw
	}
	return b
}

func migrateKV(entries map[string]json.RawMessage) map[string]json.RawMessage {
	out := make(map[string]json.RawMessage, len(entries))
	// Original (new-name) keys first, so they win over an old key that maps to the same target.
	for key, value := range entries {
		if renamedKey(key) != key {
			continue
		}
		if key == "keymap" {
			value = migrateKeymap(value)
		}
		out[key] = value
	}
	// Then move old keys that have no new-name counterpart.
	for key, value := range entries {
		next := renamedKey(key)
		if next == key {
			continue
		}
		if _, exists := out[next]; !exists {
			out[next] = value
		}
	}
	return out
}

type Persist struct {
	file  string
	every time.Duration
	kv    *KV
	log   *Logger

	mu     sync.Mutex
	stored map[string]json.RawMessage
	exts   map[string][]string // extension id → its ephemeral prefixes (registered on discovery, never removed)
	timer  *time.Timer
}

func newPersist(file string, every time.Duration, kv *KV, log *Logger) *Persist {
	return &Persist{file: file, every: every, kv: kv, log: log, stored: map[string]json.RawMessage{}, exts: map[string][]string{}}
}

func hasPrefix(key string, prefixes []string) bool {
	for _, p := range prefixes {
		if strings.HasPrefix(key, p) {
			return true
		}
	}
	return false
}

// coveredBy: a manifest "ephemeral" entry covers the key itself and everything under it
// ("lyrics.live" covers "lyrics.live" and "lyrics.live.<anything>").
func coveredBy(key string, prefixes []string) bool {
	for _, p := range prefixes {
		if key == p || strings.HasPrefix(key, p+".") {
			return true
		}
	}
	return false
}

// persistedLocked: core prefixes, and an extension's own keys minus what it declared ephemeral.
func (p *Persist) persistedLocked(key string) bool {
	if hasPrefix(key, corePersist) {
		return true
	}
	extID, _, ok := strings.Cut(key, ".")
	if !ok {
		return false
	}
	if ephemeral, known := p.exts[extID]; known && !coveredBy(key, ephemeral) {
		return true
	}
	return false
}

// migrateState brings a saved state up to date: renamed keys move, removed features' keys are dropped.
func migrateState(kv map[string]json.RawMessage) map[string]json.RawMessage {
	// config.shortcuts → keymap (the action key overrides moved out of config.*).
	if old, ok := kv["config.shortcuts"]; ok {
		if _, exists := kv["keymap"]; !exists {
			kv["keymap"] = old
		}
		delete(kv, "config.shortcuts")
	}
	for key := range kv {
		if slices.Contains(droppedKeys, key) || hasPrefix(key, droppedPrefixes) {
			delete(kv, key)
		}
	}
	return migrateKV(kv)
}

// Load reads state.json and restores the core prefixes into the KV.
func (p *Persist) Load() {
	raw, err := os.ReadFile(p.file)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			p.log.Warn("could not read %s: %v", p.file, err)
		}
		return
	}
	var state struct {
		KV map[string]json.RawMessage `json:"kv"`
	}
	if err := json.Unmarshal(raw, &state); err != nil {
		p.log.Warn("could not read %s: %v", p.file, err)
		return
	}
	state.KV = migrateState(state.KV)
	n := 0
	for key, value := range state.KV {
		if !isValidKVKey(key) {
			continue
		}
		p.stored[key] = value
		if hasPrefix(key, corePersist) {
			if _, err := p.kv.Put(key, value); err == nil {
				n++
			}
		}
	}
	p.log.Info("restored %d persisted KV entries from %s", n, filepath.Base(p.file))
}

// Start follows the bucket (after Load and the default-layout seeding) until ctx ends.
func (p *Persist) Start(ctx context.Context) error {
	return p.kv.Watch(ctx, func(key string, value json.RawMessage, deleted bool) {
		p.mu.Lock()
		defer p.mu.Unlock()
		if !p.persistedLocked(key) {
			return
		}
		if old, ok := p.stored[key]; deleted || !ok || string(old) != string(value) {
			if deleted {
				delete(p.stored, key)
			} else {
				p.stored[key] = value
			}
			if p.timer == nil {
				p.timer = time.AfterFunc(p.every, p.Save)
			}
		}
	})
}

// Register records an extension's ephemeral prefixes. Every discovered extension is registered (enabled or
// not, and the entry is never removed, so saved keys survive a disabled or missing extension); an empty list
// simply means nothing is ephemeral and every "<id>." key persists.
func (p *Persist) Register(extID string, ephemeral []string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.exts[extID] = ephemeral
}

// Restore puts an extension's saved keys back into the (memory-only) bucket, before its backend starts.
func (p *Persist) Restore(extID string) {
	prefix := extID + "."
	p.mu.Lock()
	ephemeral := p.exts[extID]
	restore := map[string]json.RawMessage{}
	for key, value := range p.stored {
		if strings.HasPrefix(key, prefix) && !coveredBy(key, ephemeral) {
			restore[key] = value
		}
	}
	p.mu.Unlock()
	n := 0
	for key, value := range restore {
		if _, exists := p.kv.Get(key); !exists {
			if _, err := p.kv.Put(key, value); err == nil {
				n++
			}
		}
	}
	if n > 0 {
		p.log.Info("restored %d persisted KV entries for %s", n, extID)
	}
}

// Flush reads the persisted keys straight from the bucket and saves: used on shutdown, so the file never
// depends on how far the watcher got.
func (p *Persist) Flush() {
	p.mu.Lock()
	exts := make(map[string][]string, len(p.exts))
	for id, eps := range p.exts {
		exts[id] = eps
	}
	p.mu.Unlock()
	persisted := func(key string) bool {
		if hasPrefix(key, corePersist) {
			return true
		}
		if extID, _, ok := strings.Cut(key, "."); ok {
			if ephemeral, known := exts[extID]; known && !coveredBy(key, ephemeral) {
				return true
			}
		}
		return false
	}
	current := map[string]json.RawMessage{}
	for _, key := range p.kv.Keys(">") {
		if !persisted(key) {
			continue
		}
		if v, ok := p.kv.Get(key); ok {
			current[key] = v
		}
	}
	p.mu.Lock()
	for key := range p.stored {
		if _, ok := current[key]; !ok && p.persistedLocked(key) {
			delete(p.stored, key)
		}
	}
	for key, v := range current {
		p.stored[key] = v
	}
	p.mu.Unlock()
	p.Save()
}

// Save writes state.json atomically.
func (p *Persist) Save() {
	p.mu.Lock()
	if p.timer != nil {
		p.timer.Stop()
		p.timer = nil
	}
	b, err := json.MarshalIndent(struct {
		SavedAt string                     `json:"savedAt"`
		KV      map[string]json.RawMessage `json:"kv"`
	}{time.Now().UTC().Format("2006-01-02T15:04:05.000Z"), p.stored}, "", "  ")
	p.mu.Unlock()
	if err == nil {
		err = writeFileAtomic(p.file, b)
	}
	if err != nil {
		p.log.Warn("could not persist state: %v", err)
	}
}

func writeFileAtomic(file string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		return err
	}
	tmp := file + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, file)
}
