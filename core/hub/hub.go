// Package hub is the Studio Hub core: an embedded NATS server (bus + JetStream KV), HTTP (UI delivery, files,
// extension mounts, /api/info), persistence, bus statistics and the extension process manager. This file
// wires them together and runs the hub's lifecycle; each part lives in its own file.
package hub

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"time"

	"github.com/libp2p/zeroconf/v2"
	"github.com/nats-io/nats-server/v2/server"
	"github.com/nats-io/nats.go"
)

//go:embed default-layouts.json
var defaultLayouts []byte

type Hub struct {
	cfg   *Config
	log   *Logger
	ns    *server.Server
	nc    *nats.Conn
	kv    *KV
	pers  *Persist
	ext   *Manager
	files *FileStore
	ui    *uiDelivery
	mdns  []*zeroconf.Server
	http  *http.Server
	proxy http.Handler // /nats → the NATS WebSocket listener

	startedAt time.Time
}

// Run starts the hub and blocks until ctx is cancelled, then shuts down in order.
func Run(ctx context.Context, cfg *Config, log *Logger) error {
	h := &Hub{cfg: cfg, log: log, startedAt: time.Now()}
	for _, d := range []string{cfg.DataDir, cfg.FilesDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			return err
		}
	}
	// Content shipped with a release executable (the OGraf graphics) is copied into files/ once per version.
	if n, err := SeedFiles(filepath.Join(cfg.Root, "files"), cfg.FilesDir, cfg.Version); err != nil {
		log.Warn("could not seed bundled files: %v", err)
	} else if n > 0 {
		log.Info("seeded %d bundled files into %s", n, cfg.FilesDir)
	}

	// Bind the HTTP port before anything else starts, so a port conflict never leaves processes behind.
	ln, err := net.Listen("tcp", net.JoinHostPort(cfg.Bind, strconv.Itoa(cfg.Port)))
	if err != nil {
		return fmt.Errorf("port %d is not available (another hub running?). Set PORT or --port to choose another: %w", cfg.Port, err)
	}
	if cfg.Port == 0 {
		cfg.Port = ln.Addr().(*net.TCPAddr).Port
	}

	if h.ns, err = startNATS(cfg, log); err != nil {
		ln.Close()
		return err
	}
	cfg.natsURL = localNATSURL(h.ns)
	if h.nc, err = inProcess(h.ns, "studio-hub"); err != nil {
		return err
	}
	if h.kv, err = openKV(h.nc, cfg.KVBucket); err != nil {
		return err
	}
	h.proxy = natsWebSocketProxy(cfg.natsWSPort)

	h.pers = newPersist(filepath.Join(cfg.DataDir, "state.json"), cfg.SaveEvery, h.kv, log)
	h.pers.Load()
	var layouts map[string]json.RawMessage
	json.Unmarshal(defaultLayouts, &layouts)
	for id, layout := range layouts {
		if _, ok := h.kv.Get("layout." + id); !ok {
			h.kv.Put("layout."+id, layout)
		}
	}
	h.ext = newManager(cfg, h.kv, h.nc, h.pers, log)
	h.files = &FileStore{root: cfg.FilesDir, maxBytes: cfg.FilesMaxBytes, nc: h.nc, isNamespace: func(ns string) bool {
		return ns == "shared" || h.ext.HasExtension(ns)
	}}
	h.ui = &uiDelivery{root: cfg.Root, ext: h.ext}

	h.http = &http.Server{Handler: h.handler(), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		if err := h.http.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Error("HTTP server: %v", err)
		}
	}()
	if err := h.ext.Init(); err != nil {
		return err
	}
	// Persistence follows the bucket only after every extension's saved keys are back in KV: its watcher's first
	// pass sees the values Load already holds, so restoring at boot arms no save and echoes nothing.
	if err := h.pers.Start(ctx); err != nil {
		return err
	}
	h.startMDNS()
	go h.reportSlowConsumers(ctx)

	urls := []string{fmt.Sprintf("http://localhost:%d", cfg.Port)}
	for _, a := range lanAddresses() {
		urls = append(urls, fmt.Sprintf("http://%s:%d", a, cfg.Port))
	}
	if len(h.mdns) > 0 {
		urls = append(urls, fmt.Sprintf("http://%s.local:%d", cfg.MDNSName, cfg.Port))
	}
	mdns := "off"
	if len(h.mdns) > 0 {
		mdns = "on"
	}
	log.Info("\x1b[1mStudio Hub v%s\x1b[0m ready (Go %s, NATS %s on %s, KV bucket %q, mDNS: %s)", cfg.Version, runtime.Version()[2:], server.VERSION, h.natsDisplayURL(), cfg.KVBucket, mdns)
	if cfg.Packaged {
		log.Info("  data: %s · files: %s · nats: %s · ext: %s", cfg.DataDir, cfg.FilesDir, cfg.NatsDir, cfg.ExtDir)
	}
	for _, u := range urls {
		log.Info("  → %s", u)
	}

	<-ctx.Done()
	h.shutdown()
	return nil
}

func (h *Hub) shutdown() {
	h.log.Info("shutting down…")
	done := make(chan struct{})
	go func() {
		h.ext.Shutdown()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		h.log.Warn("extensions did not stop within 5 s")
	}
	h.pers.Flush()
	for _, s := range h.mdns {
		s.Shutdown()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	h.http.Shutdown(ctx)
	h.nc.Close()
	h.ns.Shutdown()
	h.ns.WaitForShutdown()
}

func (h *Hub) natsDisplayURL() string {
	port := 0
	if a, ok := h.ns.Addr().(*net.TCPAddr); ok {
		port = a.Port
	}
	host := h.cfg.NatsHost
	if host == "0.0.0.0" || host == "" {
		host = "127.0.0.1"
		if ips := lanAddresses(); len(ips) > 0 {
			host = ips[0]
		}
	}
	return fmt.Sprintf("nats://%s:%d", host, port)
}

func (h *Hub) natsInfo() map[string]any {
	leafs := 0
	if h.ns != nil {
		leafs = h.ns.NumLeafNodes()
	}
	return map[string]any{
		"url": h.natsDisplayURL(), "websocketPort": h.cfg.natsWSPort, "bucket": h.cfg.KVBucket,
		"server":    map[string]any{"id": h.ns.ID(), "name": h.ns.Name(), "version": server.VERSION},
		"leafnodes": leafs, "leafRemotes": len(h.cfg.LeafURLs), "leafPort": h.cfg.LeafPort,
		"domain": nullable(h.ns.JetStreamConfig().Domain),
	}
}

// info is GET /api/info: how to reach NATS (the WebSocket port, the KV bucket), the clock, and the hub's identity.
func (h *Hub) info() map[string]any {
	host, _ := os.Hostname()
	return map[string]any{
		"name": "Studio Hub", "version": h.cfg.Version, "runtime": runtime.Version(), "packaged": h.cfg.Packaged,
		"host": h.cfg.MDNSName + ".local", "port": h.cfg.Port, "mdns": len(h.mdns) > 0, "hostname": host,
		"addresses": lanAddresses(), "pid": os.Getpid(), "startedAt": h.startedAt.UnixMilli(), "time": time.Now().UnixMilli(),
		"nats": h.natsInfo(), "stats": h.stats(),
	}
}
