package hub

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Persistence: every KV key under a core prefix, plus every key under a known extension's own id prefix, is
// written to data/state.json, at most once per SaveEvery, and flushed on a clean shutdown. Extensions opt
// momentary keys out with `"persist": false` in their property schema. A KV watcher keeps `stored` (the file's content)
// current; it also keeps saved keys of an extension that is disabled or no longer present (its registration is
// never removed), so nothing is lost by turning an extension off.
//
// keymap.<command id> is the operator's key override for one command ([combo], [] unbinds it).

// channel.<ext>.<id> are the channels operators create (media channels, OGraf renderers, playout programs): user
// configuration, so they persist like config.
var corePersist = []string{"layout.", "config.", "channel.", "timer.", "keymap."}

type Persist struct {
	file  string
	every time.Duration
	kv    *KV
	log   *Logger

	mu     sync.Mutex
	stored map[string]json.RawMessage
	exts   map[string][]string // extension id → its `"persist": false` key patterns (registered on discovery, never removed)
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

// coveredBy: a `"persist": false` pattern covers the matching keys and everything under them
// ("media.*.live" covers "media.main.live" and "media.main.live.<anything>"). covers() folds the two
// checks into one allocation-free scan, so the watcher's per-delivery test allocates nothing.
func coveredBy(key string, patterns []string) bool {
	for _, p := range patterns {
		if covers(p, key) {
			return true
		}
	}
	return false
}

// persisted: core prefixes, and an extension's own keys minus the ones its schema says not to persist. This is
// the watcher's first per-delivery test: it runs before any value work (JSON check, comparison, copy).
func persisted(key string, exts map[string][]string) bool {
	if hasPrefix(key, corePersist) {
		return true
	}
	extID, _, ok := strings.Cut(key, ".")
	if !ok {
		return false
	}
	ephemeral, known := exts[extID]
	if !known {
		return false
	}
	return !coveredBy(key, ephemeral)
}

// persistedLocked: persisted() against the registrations this Persist holds (the caller holds mu).
func (p *Persist) persistedLocked(key string) bool {
	return persisted(key, p.exts)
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

// Start follows the bucket after Load, the default-layout seeding and the extensions' restore pass, until ctx ends.
// It watches raw values and keeps them as delivered: no JSON work happens on a delivery.
func (p *Persist) Start(ctx context.Context) error {
	return p.kv.WatchRaw(ctx, p.watchUpdate)
}

// watchUpdate applies one KV delivery to the file's content. Start runs it once for every key already in the
// bucket, so restored values (which came from p.stored) compare equal and arm no save: a clean boot does not
// rewrite an unchanged state file.
//
// The key's decision comes first and costs a few string compares with no allocation and no value scan: the
// vast majority of writes in a live show (faders, presence heartbeats, ephemeral outputs) are not persisted
// and stop right there. A key that is saved pays only a copy and the no-op comparison. Encoding is the save
// boundary's job (Save runs asJSON), so an invalid value from a foreign client cannot reach state.json but
// also costs the watcher nothing.
func (p *Persist) watchUpdate(key string, value []byte, deleted bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.persistedLocked(key) {
		return
	}
	if deleted {
		if _, ok := p.stored[key]; !ok { // a deletion of a key the file does not hold is not a change
			return
		}
		delete(p.stored, key)
	} else {
		if old, ok := p.stored[key]; ok && bytes.Equal(old, value) {
			return
		}
		p.stored[key] = append(json.RawMessage(nil), value...) // the watcher reuses its message buffers
	}
	if p.timer == nil {
		p.timer = time.AfterFunc(p.every, p.Save)
	}
}

// Register records an extension's `"persist": false` key patterns. Every discovered extension is registered (enabled or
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
			// stored values are raw deliveries; put back the encoded form the file has always restored
			if _, err := p.kv.Put(key, asJSON(value)); err == nil {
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
	current := map[string]json.RawMessage{}
	for _, key := range p.kv.Keys(">") {
		if !persisted(key, exts) {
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

// Save writes state.json atomically. The map is cloned under the lock and encoded and serialized outside it, so a
// large file never blocks the KV watcher; stored values are replaced, never mutated, so sharing them with the
// clone is safe. This is where a value becomes JSON (asJSON): the watcher stores raw bytes, and everything that
// reaches the file is valid JSON (a plain-text foreign value becomes a string).
func (p *Persist) Save() {
	p.mu.Lock()
	if p.timer != nil {
		p.timer.Stop()
		p.timer = nil
	}
	stored := maps.Clone(p.stored)
	p.mu.Unlock()
	for key, value := range stored {
		stored[key] = asJSON(value)
	}
	b, err := json.MarshalIndent(struct {
		SavedAt string                     `json:"savedAt"`
		KV      map[string]json.RawMessage `json:"kv"`
	}{time.Now().UTC().Format("2006-01-02T15:04:05.000Z"), stored}, "", "  ")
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
