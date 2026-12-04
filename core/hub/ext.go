package hub

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/nats-io/nats.go"
)

// Manager orchestrates extensions: it discovers ext/<id>/manifest.json and, for each known one, restores its
// persisted KV keys and runs its backend when enabled. The parts live elsewhere:
//
//	manifest.go  reading and checking manifests (pure)   process.go  a backend's process lifecycle
//	runtime.go   how a backend is started (Node/exec)    control.go  the NATS service studio-hub
//	watch.go     polling the folder for hot reload
//
// Nothing an extension declares is copied into KV: browsers read the resolved manifest (/ext/<id>/manifest.json,
// ManifestJSON) once per rev and derive panels, outputs and commands from it plus the status record, so a crashed
// or disabled extension leaves no stale record behind.
//
// Backends are plain NATS clients of the embedded server, in any language. Their contract: environment variables
// (process.go), ext.<id>.ready once up, ext.<id>.shutdown / stdin EOF to stop, ext.<id>.http for HTTP mounts.
// KV written here: ext.<id> (the status record everyone reads) and config.ext.<id> ({ enabled }).

type extension struct {
	id, dirName, dirPath string
	manifest             manifest
	rev                  int
	manifestJSON         []byte // the resolved /ext/<id>/manifest.json, immutable for one rev
	manifestRev          int    // the rev manifestJSON was resolved from
	sup                  *Supervisor
	stdin                io.WriteCloser
	status               string
	pid                  int
	startedAt            int64
	lastError            *string
	stderrTail           []string
	opMu                 sync.Mutex

	// enabled caches the effective enable state (isEnabled): config.ext.<id>.enabled when the key exists, the
	// manifest's "enabled" default otherwise. The manager reads it from KV at discovery and every apply, and
	// follows later writes with a KV watcher, so no status update needs a JetStream round trip. Guarded by m.mu.
	enabled bool

	// pubMu serializes writes of ext.<id>; pubSeq numbers each snapshot (under m.mu) and pubDone records the last
	// one written (under pubMu), so an older record can never overwrite a newer one when the Puts race.
	pubMu   sync.Mutex
	pubSeq  uint64
	pubDone uint64
}

type Manager struct {
	cfg  *Config
	dir  string
	kv   *KV
	nc   *nats.Conn
	log  *Logger
	pers *Persist

	// firstRev is every extension's rev at discovery: the hub's start time, so revs never repeat across hub runs
	// (browsers import panel modules as ?rev=N and keep them per URL; a rev reused after a restart would hand an
	// open station the module it loaded before).
	firstRev int

	// filesSecret signs each backend's files token (FilesToken): a backend may rename and delete anywhere in its
	// own namespace, a browser only in the folders the manifest manages. New every hub run.
	filesSecret []byte

	mu           sync.RWMutex
	exts         map[string]*extension
	shuttingDown bool
	scanMu       sync.Mutex
	watcher      *pollWatcher
	cfgWatch     context.CancelFunc // stops the config.ext.<id> watcher (Shutdown)

	// routes is the HTTP mount table, rebuilt under m.mu when a manifest or a status (disabled) changes and read
	// lock-free on every request: HTTP routing never waits for the manager lock.
	routes atomic.Pointer[[]httpRoute]
}

// httpRoute is one declared HTTP mount prefix of an extension that may serve requests.
type httpRoute struct {
	prefix, id, status string
}

func newManager(cfg *Config, kv *KV, nc *nats.Conn, pers *Persist, log *Logger) *Manager {
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		panic(err) // the system has no randomness: nothing else here would be safe either
	}
	return &Manager{cfg: cfg, dir: cfg.ExtDir, kv: kv, nc: nc, pers: pers, log: log, exts: map[string]*extension{},
		firstRev: int(time.Now().UnixMilli()), filesSecret: secret}
}

// FilesToken is the token that lets namespace ns's own backend change any of its files (STUDIO_FILES_TOKEN).
func (m *Manager) FilesToken(ns string) string {
	mac := hmac.New(sha256.New, m.filesSecret)
	mac.Write([]byte("files:" + ns))
	return hex.EncodeToString(mac.Sum(nil))
}

// ManagedFolders is the manifest's `files.managed` for namespace ns: the folders where any client may rename and
// delete. declared is false when the extension says nothing (every path is open, as before) or ns is not one.
func (m *Manager) ManagedFolders(ns string) (folders []string, declared bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	ext := m.exts[ns]
	if ext == nil || ext.manifest.Files.Managed == nil {
		return nil, false
	}
	return append([]string(nil), ext.manifest.Files.Managed...), true
}

func (m *Manager) Init() error {
	if err := os.MkdirAll(m.dir, 0o755); err != nil {
		return err
	}
	if _, err := m.nc.Subscribe("ext.*.ready", m.onReady); err != nil {
		return err
	}
	if err := addControlService(m.nc, m.cfg.Version, m); err != nil {
		return err
	}
	m.scan(false)
	m.watchConfig()
	m.watcher = newPollWatcher(m.dir, m.cfg.WatchEvery, m.onFsChanges, m.log)
	return nil
}

// watchConfig follows config.ext.* so the enabled cache stays current without a KV Get on every status update, and
// a write takes effect at once: a client writing the key directly (nats kv put) starts or stops the extension, as the
// toggle does. The watch is filtered by JetStream and raw, so a fader write or a presence heartbeat is never delivered
// to the hub's consumer and no value is JSON-converted on arrival; only a matching config record is parsed, for
// `enabled`. A change of the effective state goes to one worker, so a slow stop never holds up the watch, and the
// changes are applied in the order they arrived.
func (m *Manager) watchConfig() {
	ctx, cancel := context.WithCancel(context.Background())
	m.mu.Lock()
	m.cfgWatch = cancel
	m.mu.Unlock()
	changes := make(chan string, 64)
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case id := <-changes:
				m.applyConfig(id)
			}
		}
	}()
	err := m.kv.WatchRawPattern(ctx, "config.ext.>", func(key string, value []byte, deleted bool) {
		id, changed := m.onConfigChange(key, value, deleted)
		if !changed {
			return
		}
		select {
		case changes <- id:
		case <-ctx.Done():
		}
	})
	if err != nil {
		cancel()
		m.log.Warn("cannot watch config.ext.*: %v (enable state stays as read at startup)", err)
	}
}

// onConfigChange updates the enabled cache from one KV delivery of config.ext.<id>: the whole value, or its removal
// (→ the manifest default). It returns the extension's id and whether its effective state changed, which is what asks
// for an apply. The watch is filtered, so this only re-checks the shape of the key; a matching record is decoded for
// `enabled` alone (a value that is not an object with that field means "unset" → the manifest default).
func (m *Manager) onConfigChange(key string, value []byte, deleted bool) (string, bool) {
	id, ok := strings.CutPrefix(key, "config.ext.")
	if !ok || id == "" || strings.Contains(id, ".") {
		return "", false
	}
	var cfg struct {
		Enabled *bool `json:"enabled"`
	}
	var enabled *bool
	if !deleted && json.Unmarshal(value, &cfg) == nil {
		enabled = cfg.Enabled
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	ext := m.exts[id]
	if ext == nil {
		return "", false // not discovered yet: the scan reads the key when it finds the extension
	}
	next := enabledValue(ext, enabled)
	changed := next != ext.enabled
	ext.enabled = next
	return id, changed
}

// applyConfig applies a config.ext.<id> change. apply reads the key again, so writes that arrive close together
// converge on the last one.
func (m *Manager) applyConfig(id string) {
	m.mu.RLock()
	ext := m.exts[id]
	m.mu.RUnlock()
	if ext != nil {
		m.apply(ext, false)
	}
}

// ───────────────────────── discovery and the enable/disable steps ─────────────────────────

func (m *Manager) scan(restart bool) {
	m.scanMu.Lock()
	defer m.scanMu.Unlock()
	found := map[string]bool{}
	entries, err := os.ReadDir(m.dir)
	if err != nil {
		m.log.Warn("cannot read %s: %v", m.dir, err)
	}
	for _, d := range entries {
		if !d.IsDir() || strings.HasPrefix(d.Name(), ".") || d.Name() == "node_modules" {
			continue
		}
		dirPath := filepath.Join(m.dir, d.Name())
		if !exists(filepath.Join(dirPath, "manifest.json")) {
			continue
		}
		rec, err := readManifest(dirPath, d.Name())
		if err != nil {
			m.log.Error("extension %q failed to load: %v", d.Name(), err)
			continue
		}
		if found[rec.id] {
			m.log.Warn("duplicate extension id %q in %s, skipped", rec.id, d.Name())
			continue
		}
		found[rec.id] = true
		m.mu.Lock()
		ext, added := m.exts[rec.id], false
		if ext != nil {
			ext.manifest, ext.dirPath, ext.dirName = rec.manifest, rec.dirPath, rec.dirName
			ext.rev++
		} else {
			rec.rev, rec.status = m.firstRev, "stopped"
			rec.enabled = enabledValue(rec, nil) // unset → the manifest default; apply() reads config.ext.<id> right after
			m.exts[rec.id] = rec
			added = true
		}
		m.mu.Unlock()
		if added {
			m.log.Info("extension discovered: %s (%s v%s)", rec.id, rec.manifest.name(rec.id), rec.manifest.version())
		}
	}
	m.mu.RLock()
	var removed, all []*extension
	for id, ext := range m.exts {
		if found[id] {
			all = append(all, ext)
		} else {
			removed = append(removed, ext)
		}
	}
	m.mu.RUnlock()
	for _, ext := range removed {
		m.stop(ext)
		m.mu.Lock()
		delete(m.exts, ext.id)
		m.rebuildRoutesLocked()
		m.mu.Unlock()
		// Under pubMu, so a status write that is already in flight lands before the deletion, never after it.
		ext.pubMu.Lock()
		m.kv.Delete("ext." + ext.id)
		ext.pubMu.Unlock()
		m.log.Info("extension removed: %s", ext.id)
	}
	slices.SortFunc(all, func(a, b *extension) int { return strings.Compare(a.id, b.id) })
	for _, ext := range all {
		m.apply(ext, restart)
	}
}

// shellExtension holds the shell's own panels, the Extensions panel among them: it is always enabled, or nothing
// in the UI could enable it again.
const shellExtension = "shell"

// enabledValue: the effective enable state for one config.ext.<id> value (nil when unset or unusable): the shell is
// always enabled; otherwise the config decides, and an unset value falls back to the manifest's "enabled" default
// (true when absent).
func enabledValue(ext *extension, cfg *bool) bool {
	if ext.id == shellExtension {
		return true
	}
	if cfg != nil {
		return *cfg
	}
	return ext.manifest.enabledDefault()
}

// configEnabled reads config.ext.<id>.enabled from KV; nil when the key is absent or not shaped like it (no lock
// held: this is a JetStream round trip).
func (m *Manager) configEnabled(id string) *bool {
	var cfg struct {
		Enabled *bool `json:"enabled"`
	}
	if m.kv.GetInto("config.ext."+id, &cfg) {
		return cfg.Enabled
	}
	return nil
}

// refreshEnabled re-reads config.ext.<id> and caches it; it returns the value it cached.
func (m *Manager) refreshEnabled(ext *extension) bool {
	var cfg *bool
	if ext.id != shellExtension {
		cfg = m.configEnabled(ext.id)
	}
	m.mu.Lock()
	ext.enabled = enabledValue(ext, cfg)
	enabled := ext.enabled
	m.mu.Unlock()
	return enabled
}

// isEnabled is the cached enable state. The caller must not hold m.mu (a read lock taken while holding one can
// deadlock against a waiting writer).
func (m *Manager) isEnabled(ext *extension) bool {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return ext.enabled
}

// manifestOf returns a snapshot of the extension's manifest: the struct is replaced (never mutated) under m.mu by
// discovery and reload, and its slices/raw messages are immutable, so a copy read outside the lock is safe.
func (m *Manager) manifestOf(ext *extension) manifest {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return ext.manifest
}

// apply brings an extension to its wanted state. Every known extension's saved KV keys are restored first (a
// disabled one's state stays visible in KV, cues and links); an enabled one then gets its backend started.
func (m *Manager) apply(ext *extension, restart bool) {
	ext.opMu.Lock()
	defer ext.opMu.Unlock()
	m.mu.RLock()
	down := m.shuttingDown
	m.mu.RUnlock()
	if down {
		return // Shutdown has begun and stops every backend: nothing starts after it (see Shutdown)
	}
	man := m.manifestOf(ext)
	// Registered whether enabled or not: persistence covers every "<id>." key minus its `"persist": false` properties.
	m.pers.Register(ext.id, man.ephemeralPatterns(ext.id))
	m.pers.Restore(ext.id)
	for _, issue := range man.declarationIssues(ext.id) {
		m.log.Warn("extension %s: %s", ext.id, issue)
	}
	if m.refreshEnabled(ext) {
		if man.hasBackend() {
			if restart && ext.sup != nil && ext.sup.Running() {
				m.stop(ext)
			}
			if ext.sup == nil || (!ext.sup.Running() && !ext.sup.Pending()) {
				m.start(ext)
			}
		} else {
			m.setStatus(ext, "ui-only")
		}
	} else {
		m.stop(ext)
		m.setStatus(ext, "disabled")
	}
	m.publish(ext)
}

// setStatus changes the status under m.mu; the caller publishes the record afterwards (publish snapshots under the
// lock and writes ext.<id> outside it).
func (m *Manager) setStatus(ext *extension, status string) {
	m.mu.Lock()
	ext.status = status
	m.mu.Unlock()
}

// ───────────────────────── the status record ext.<id> ─────────────────────────

// info is the ext.<id> record: the backend's dynamic state. The static manifest (name, description, version,
// author, panels, outputs, i18n, backend) is served at /ext/<id>/manifest.json and fetched by the browser once
// per rev; copying it into every status update is what made this value large. m.mu held.
func (m *Manager) info(ext *extension) map[string]any {
	restarts := 0
	if ext.sup != nil {
		restarts = ext.sup.Restarts()
	}
	rec := map[string]any{"enabled": ext.enabled, "status": ext.status, "restarts": restarts, "rev": ext.rev}
	if ext.pid != 0 {
		rec["pid"] = ext.pid
	}
	if ext.startedAt != 0 {
		rec["startedAt"] = ext.startedAt
	}
	if ext.lastError != nil {
		rec["lastError"] = *ext.lastError
	}
	return rec
}

// statusUpdate is one pending write of ext.<id>: the record as of seq, snapshotted under m.mu so that transitions
// stay ordered, and written after unlocking by writeStatus.
type statusUpdate struct {
	ext *extension
	seq uint64
	rec map[string]any
}

// statusUpdateLocked numbers and snapshots the record, and refreshes the HTTP route table (it depends on the
// extension's status). m.mu held.
func (m *Manager) statusUpdateLocked(ext *extension) statusUpdate {
	ext.pubSeq++
	m.rebuildRoutesLocked()
	return statusUpdate{ext: ext, seq: ext.pubSeq, rec: m.info(ext)}
}

// publish snapshots ext.<id> under the lock and writes it outside: the JetStream Put must never hold m.mu, which
// every HTTP request reads for routing.
func (m *Manager) publish(ext *extension) {
	m.mu.Lock()
	u := m.statusUpdateLocked(ext)
	m.mu.Unlock()
	m.writeStatus(u)
}

// writeStatus writes one snapshot. Writes of the same extension are serialized, and a record older than the last
// one written is dropped, so concurrent Puts can never leave an older status in KV. A removed extension's record is
// not written at all (scan deletes the key).
func (m *Manager) writeStatus(u statusUpdate) {
	u.ext.pubMu.Lock()
	defer u.ext.pubMu.Unlock()
	if u.seq <= u.ext.pubDone {
		return
	}
	m.mu.RLock()
	current := m.exts[u.ext.id] == u.ext
	m.mu.RUnlock()
	if !current {
		return
	}
	if _, err := m.kv.PutValue("ext."+u.ext.id, u.rec); err != nil {
		m.log.Warn("could not write ext.%s: %v", u.ext.id, err)
		return
	}
	u.ext.pubDone = u.seq
}

// ───────────────────────── lookups for the HTTP side ─────────────────────────

// rebuildRoutesLocked rebuilds the extension HTTP mount table (m.mu held). It is called whenever a manifest or a
// status changes; HTTPRoute then reads it with one atomic load, so request routing never waits for m.mu.
func (m *Manager) rebuildRoutesLocked() {
	routes := []httpRoute{}
	for _, ext := range m.exts {
		if !ext.manifest.hasBackend() || ext.status == "disabled" {
			continue
		}
		for _, p := range ext.manifest.httpPrefixes() {
			routes = append(routes, httpRoute{prefix: p, id: ext.id, status: ext.status})
		}
	}
	// Longest prefix first: the first match is the winner.
	slices.SortFunc(routes, func(a, b httpRoute) int {
		if c := len(b.prefix) - len(a.prefix); c != 0 {
			return c
		}
		return strings.Compare(a.prefix, b.prefix)
	})
	m.routes.Store(&routes)
}

// HTTPRoute finds the extension that declared the longest prefix of pathname ("http": ["/ograf/v1"]). It never
// takes m.mu: the table is an immutable snapshot swapped by rebuildRoutesLocked.
func (m *Manager) HTTPRoute(pathname string) (id, prefix, status string, ok bool) {
	routes := m.routes.Load()
	if routes == nil {
		return "", "", "", false
	}
	for _, r := range *routes {
		if pathname == r.prefix || strings.HasPrefix(pathname, r.prefix+"/") {
			return r.id, r.prefix, r.status, true
		}
	}
	return "", "", "", false
}

// StaticDir returns an extension's folder and the backend file that must not be served.
func (m *Manager) StaticDir(id string) (dir, deny string, ok bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	ext := m.exts[id]
	if ext == nil {
		return "", "", false
	}
	return ext.dirPath, ext.manifest.backendEntry, true
}

func (m *Manager) HasExtension(id string) bool {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.exts[id] != nil
}

// ManifestJSON is /ext/<id>/manifest.json: the file as written, with what the hub resolves from the folder —
// "panels" (every panels/<id>.js plus manifest entries, with their icons) and "locales" (the locales/*.json
// languages). Browsers fetch it once per rev; a UI-file save bumps rev, so a new panel or catalog shows up. A
// resolved manifest is immutable for one rev, so it is cached: every request after the first is a copy of the
// slice header, no disk reads and no panel-folder walk.
func (m *Manager) ManifestJSON(id string) ([]byte, bool) {
	m.mu.RLock()
	ext := m.exts[id]
	if ext == nil {
		m.mu.RUnlock()
		return nil, false
	}
	if ext.manifestJSON != nil && ext.manifestRev == ext.rev {
		out := ext.manifestJSON
		m.mu.RUnlock()
		return out, true
	}
	dirPath, rev := ext.dirPath, ext.rev
	m.mu.RUnlock()

	raw, err := os.ReadFile(filepath.Join(dirPath, "manifest.json"))
	if err != nil {
		return nil, false
	}
	doc := map[string]any{}
	var man manifest
	if json.Unmarshal(raw, &doc) != nil || json.Unmarshal(raw, &man) != nil {
		return nil, false
	}
	doc["panels"] = man.panels(dirPath)
	doc["locales"] = localeLangs(dirPath)
	out, err := json.Marshal(doc)
	if err != nil {
		return nil, false
	}
	m.mu.Lock()
	// Cache only if this is still the same extension at the same rev: a reload during the reads above bumps rev,
	// and its own call resolves the new manifest.
	if m.exts[id] == ext && ext.rev == rev {
		ext.manifestJSON, ext.manifestRev = out, rev
	}
	m.mu.Unlock()
	return out, true
}

// ───────────────────────── operations (used by control.go and hot reload) ─────────────────────────

func (m *Manager) get(id string) (*extension, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if ext := m.exts[id]; ext != nil {
		return ext, nil
	}
	return nil, fmt.Errorf("unknown extension %q", id)
}

func (m *Manager) Toggle(id string, enabled bool) error {
	ext, err := m.get(id)
	if err != nil {
		return err
	}
	if id == shellExtension && !enabled {
		return fmt.Errorf("the %s extension holds the Extensions panel and cannot be disabled", id)
	}
	key := "config.ext." + id
	cfg := map[string]any{}
	m.kv.GetInto(key, &cfg)
	cfg["enabled"] = enabled
	if _, err := m.kv.PutValue(key, cfg); err != nil {
		return err
	}
	m.mu.Lock()
	ext.enabled = enabledValue(ext, &enabled) // apply re-reads it, but a concurrent publish must not show the old value
	m.mu.Unlock()
	if ext.sup != nil {
		ext.sup.ResetBackoff()
	}
	m.log.Info("extension %s %s", id, map[bool]string{true: "enabled", false: "disabled"}[enabled])
	m.apply(ext, false)
	return nil
}

func (m *Manager) Restart(id string) error {
	ext, err := m.get(id)
	if err != nil {
		return err
	}
	man := m.manifestOf(ext)
	if !man.hasBackend() {
		return fmt.Errorf("%q has no backend", id)
	}
	if !m.isEnabled(ext) {
		return fmt.Errorf("%q is disabled", id)
	}
	ext.opMu.Lock()
	defer ext.opMu.Unlock()
	if ext.sup != nil {
		ext.sup.ResetBackoff()
	}
	m.stop(ext)
	m.start(ext)
	return nil
}

// Kill SIGKILLs the backend to simulate a hard driver crash.
func (m *Manager) Kill(id string) error {
	ext, err := m.get(id)
	if err != nil {
		return err
	}
	if ext.sup == nil || !ext.sup.Running() {
		return fmt.Errorf("%q has no running backend", id)
	}
	m.log.Warn("[%s] killing backend (simulated crash)", id)
	ext.sup.Kill()
	return nil
}

// Reload re-reads one extension's manifest and restarts it; with no id it rescans the extensions folder.
func (m *Manager) Reload(id string) error {
	if id == "" {
		m.scan(true)
		return nil
	}
	ext, err := m.get(id)
	if err != nil {
		return err
	}
	m.mu.RLock()
	dirPath, dirName := ext.dirPath, ext.dirName
	m.mu.RUnlock()
	rec, err := readManifest(dirPath, dirName)
	if err != nil {
		return fmt.Errorf("manifest error: %v", err)
	}
	m.mu.Lock()
	ext.manifest = rec.manifest
	ext.rev++
	m.rebuildRoutesLocked() // the declared HTTP prefixes may have changed
	rev := ext.rev
	m.mu.Unlock()
	if ext.sup != nil {
		ext.sup.ResetBackoff()
	}
	m.log.Info("extension %s reloaded (rev %d)", id, rev)
	m.apply(ext, true)
	return nil
}

func (m *Manager) Shutdown() {
	m.mu.Lock()
	m.shuttingDown = true
	if m.cfgWatch != nil {
		m.cfgWatch()
		m.cfgWatch = nil
	}
	all := make([]*extension, 0, len(m.exts))
	for _, e := range m.exts {
		all = append(all, e)
	}
	m.mu.Unlock()
	if m.watcher != nil {
		m.watcher.Stop()
	}
	var wg sync.WaitGroup
	for _, e := range all {
		wg.Add(1)
		go func() {
			defer wg.Done()
			// opMu orders this stop against an apply in flight: one that holds the lock is stopped here, and one that
			// gets it later sees shuttingDown and starts nothing.
			e.opMu.Lock()
			defer e.opMu.Unlock()
			m.stop(e)
		}()
	}
	wg.Wait()
}

// ───────────────────────── hot reload ─────────────────────────

var uiExtRe = regexp.MustCompile(`(?i)\.(css|html|svg|png|jpe?g|webp|woff2?)$`)

// onFsChanges handles one debounced batch: new, removed or broken folders mean one rescan (which starts what
// it discovers); edits inside known extensions hot-reload just those.
func (m *Manager) onFsChanges(changes map[string][]string) {
	m.mu.RLock()
	shutting := m.shuttingDown
	known := map[string]*extension{}
	dirs := map[string]string{}
	for _, e := range m.exts {
		known[e.dirName] = e
		dirs[e.dirName] = e.dirPath
	}
	m.mu.RUnlock()
	if shutting {
		return
	}
	rescan := false
	for dirName := range changes {
		if ext := known[dirName]; ext == nil || !exists(filepath.Join(dirs[dirName], "manifest.json")) {
			rescan = true
			delete(known, dirName)
		}
	}
	if rescan {
		m.scan(false)
	}
	for dirName, files := range changes {
		if ext := known[dirName]; ext != nil {
			m.onFsChange(ext, files)
		}
	}
}

// onFsChange: UI files (panel modules and panels/, locales, styles, images) bump `rev` so open panels remount;
// anything else (the manifest, backend code) reloads the extension and restarts its backend.
func (m *Manager) onFsChange(ext *extension, files []string) {
	m.mu.RLock()
	id, ui := ext.id, ext.manifest.uiFiles(ext.dirPath) // both immutable for a rev; uiFiles is precomputed
	m.mu.RUnlock()
	for _, f := range files {
		if f == "" || f == "manifest.json" || !(ui[f] || strings.HasPrefix(f, "panels/") || strings.HasPrefix(f, "locales/") || uiExtRe.MatchString(f)) {
			m.log.Info("[%s] files changed (%s); reloading backend + UI", id, strings.Join(files, ", "))
			if err := m.Reload(id); err != nil {
				m.log.Error("hot reload failed: %v", err)
			}
			return
		}
	}
	m.mu.Lock()
	ext.rev++
	rev := ext.rev
	m.mu.Unlock()
	m.log.Info("[%s] UI changed (%s); hot-reloading panels (rev %d)", id, strings.Join(files, ", "), rev)
	m.publish(ext)
}
