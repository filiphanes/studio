// Command studio-hub runs the Studio Hub core: embedded NATS (bus + JetStream KV), the web UI and its
// WebSocket bus, file storage and the extension process manager.
//
//	go run ./core/studio-hub                 from a checkout: serves ./public, runs ./ext
//	studio-hub --port 8090                  a release executable carries the app and unpacks it once
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"net/http"
	_ "net/http/pprof"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"studiohub/core/hub"
	"studiohub/core/payload"
)

var version = "" // set with -ldflags "-X main.version=…" by core/release

type listFlag []string

func (l *listFlag) String() string     { return strings.Join(*l, ",") }
func (l *listFlag) Set(v string) error { *l = append(*l, splitList(v)...); return nil }

func splitList(v string) []string {
	out := []string{}
	for _, s := range strings.Split(v, ",") {
		if s = strings.TrimSpace(s); s != "" {
			out = append(out, s)
		}
	}
	return out
}

func env(name, def string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return def
}

func envInt(name string, def int) int {
	if v, err := strconv.Atoi(os.Getenv(name)); err == nil {
		return v
	}
	return def
}

const usage = `Studio Hub %s: broadcast and show-control hub
Usage: studio-hub [options]
  --port <n>                HTTP/WebSocket port (default 8080, env PORT)
  --data <dir>              layouts, settings and extension state (default ./data, env STUDIO_DATA_DIR)
  --files <dir>             uploaded and bundled files (default ./files, env STUDIO_FILES_DIR)
  --nats-store <dir>        JetStream store folder (default ./nats, env STUDIO_NATS_DIR)
  --ext <dir>               extensions folder (default: the bundled ones, env STUDIO_EXT_DIR)
  --export-ext <dir>        copy the bundled extensions to <dir> to customise them, then exit
  --nats-port <n>           NATS client port for extensions and other NATS clients (default 4222, -1 random, env NATS_PORT)
  --nats-host <addr>        NATS listen address (default 0.0.0.0, env NATS_HOST)
  --leaf-port <n>           accept leafnode links from other hubs on this port (env NATS_LEAF_PORT; usually 7422)
  --leaf <url>              link this hub as a leafnode to another hub or NATS (repeatable, env NATS_LEAF_URL)
  --nats-ws-port <n>        NATS over WebSocket: browsers connect here directly (default 4223, -1 random, env NATS_WS_PORT)
  --nats-http-port <n>      nats-server monitoring endpoint (env NATS_HTTP_PORT)
  --no-mdns                 do not advertise <name>.local (env STUDIO_MDNS=0)
  --version, --help
Relative paths in extension configs (e.g. ../lenverse) resolve against the working folder (env STUDIO_HOME).
JavaScript extensions need Node.js 22+ (on PATH or STUDIO_NODE), Python ones Python 3 (STUDIO_PYTHON).
`

func main() {
	log := hub.NewLogger()
	fs := flag.NewFlagSet("studio-hub", flag.ExitOnError)
	port := fs.Int("port", envInt("PORT", 8080), "")
	data := fs.String("data", os.Getenv("STUDIO_DATA_DIR"), "")
	files := fs.String("files", os.Getenv("STUDIO_FILES_DIR"), "")
	natsStore := fs.String("nats-store", os.Getenv("STUDIO_NATS_DIR"), "")
	extDir := fs.String("ext", env("STUDIO_EXT_DIR", os.Getenv("STUDIO_EXTENSIONS_DIR")), "")
	fs.StringVar(extDir, "extensions", *extDir, "") // old name, kept so existing scripts keep working
	export := fs.String("export-ext", "", "")
	fs.StringVar(export, "export-extensions", "", "") // old name, kept so existing scripts keep working
	natsPort := fs.Int("nats-port", envInt("NATS_PORT", 4222), "")
	natsHost := fs.String("nats-host", env("NATS_HOST", "0.0.0.0"), "")
	leafPort := fs.Int("leaf-port", envInt("NATS_LEAF_PORT", 0), "")
	var leafs listFlag = splitList(os.Getenv("NATS_LEAF_URL"))
	fs.Var(&leafs, "leaf", "")
	wsPort := fs.Int("nats-ws-port", envInt("NATS_WS_PORT", 4223), "")
	httpPort := fs.Int("nats-http-port", envInt("NATS_HTTP_PORT", 0), "")
	noMDNS := fs.Bool("no-mdns", os.Getenv("STUDIO_MDNS") == "0", "")
	showVersion := fs.Bool("version", false, "")
	fs.Bool("v", false, "")
	fs.Usage = func() { fmt.Printf(usage, resolveVersion("")) }
	fs.Parse(os.Args[1:])

	root, packaged, err := findRoot()
	if err != nil {
		log.Error("%v", err)
		os.Exit(1)
	}
	ver := resolveVersion(root)
	if *showVersion || fs.Lookup("v").Value.String() == "true" {
		fmt.Printf("studio-hub %s\n", ver)
		return
	}
	if *export != "" {
		dst, _ := filepath.Abs(*export)
		if err := copyTree(filepath.Join(root, "ext"), dst); err != nil {
			log.Error("%v", err)
			os.Exit(1)
		}
		fmt.Printf("Bundled extensions copied to %s. Run with --ext %s to use them.\n", dst, dst)
		return
	}

	home := os.Getenv("STUDIO_HOME")
	if home == "" {
		if packaged {
			home, _ = os.Getwd()
		} else {
			home = root
		}
	}
	home, _ = filepath.Abs(home)
	abs := func(p, def string) string {
		if p == "" {
			p = def
		}
		if !filepath.IsAbs(p) {
			p = filepath.Join(home, p)
		}
		return filepath.Clean(p)
	}
	cfg := &hub.Config{
		Version: ver, Root: root, Home: home, Packaged: packaged,
		DataDir: abs(*data, "data"), FilesDir: abs(*files, "files"), NatsDir: abs(*natsStore, "nats"),
		ExtDir: abs(*extDir, filepath.Join(root, "ext")),
		Port:   *port, Bind: env("HOST", "0.0.0.0"),
		MDNS: !*noMDNS, MDNSName: strings.ToLower(env("STUDIO_MDNS_NAME", "studio")),
		NatsHost: *natsHost, NatsPort: *natsPort, NatsHTTPPort: *httpPort, NatsWSPort: *wsPort,
		LeafPort: *leafPort, LeafURLs: leafs, JSDomain: env("STUDIO_JS_DOMAIN", ""), KVBucket: env("NATS_KV_BUCKET", "studio"),
		FilesMaxBytes: int64(envInt("STUDIO_FILES_MAX_MB", 2048)) * 1024 * 1024,
		SaveEvery:     time.Duration(envInt("STUDIO_SAVE_MS", 2000)) * time.Millisecond,
		WatchEvery:    time.Duration(envInt("STUDIO_WATCH_MS", 2000)) * time.Millisecond,
		NodeBin:       os.Getenv("STUDIO_NODE"), PythonBin: os.Getenv("STUDIO_PYTHON"),
	}
	if cfg.JSDomain == "" {
		host, _ := os.Hostname()
		cfg.JSDomain = "studio-" + strings.ToLower(strings.Map(func(r rune) rune {
			if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' {
				return r
			}
			return '-'
		}, host)) + "-" + strconv.Itoa(cfg.Port) // unique per hub, also for several hubs on one machine
	}

	if addr := os.Getenv("STUDIO_PPROF"); addr != "" { // e.g. 127.0.0.1:6060 → go tool pprof http://127.0.0.1:6060/debug/pprof/profile
		go http.ListenAndServe(addr, nil)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	go func() {
		<-ctx.Done()
		stop() // a second Ctrl+C exits at once
		time.Sleep(8 * time.Second)
		log.Error("shutdown took too long, exiting")
		os.Exit(1)
	}()
	if err := hub.Run(ctx, cfg, log); err != nil {
		log.Error("%v", err)
		os.Exit(1)
	}
}

// findRoot locates the app files: STUDIO_ROOT, the embedded payload, or a checkout around the working folder
// or the executable.
func findRoot() (root string, packaged bool, err error) {
	if r := os.Getenv("STUDIO_ROOT"); r != "" {
		r, _ = filepath.Abs(r)
		return r, false, nil
	}
	if payload.Archive != nil {
		base := os.Getenv("STUDIO_CACHE")
		if base == "" {
			if c, err := os.UserCacheDir(); err == nil {
				base = filepath.Join(c, "studio-hub")
			} else {
				base = filepath.Join(os.TempDir(), "studio-hub")
			}
		}
		r, err := payload.Unpack(base, resolveVersion(""))
		return r, true, err
	}
	starts := []string{}
	if wd, err := os.Getwd(); err == nil {
		starts = append(starts, wd)
	}
	if exe, err := os.Executable(); err == nil {
		starts = append(starts, filepath.Dir(exe))
	}
	for _, s := range starts {
		for d := s; ; d = filepath.Dir(d) {
			if _, err := os.Stat(filepath.Join(d, "public", "index.html")); err == nil {
				if _, err := os.Stat(filepath.Join(d, "sdk", "node", "host.js")); err == nil {
					return d, false, nil
				}
			}
			if filepath.Dir(d) == d {
				break
			}
		}
	}
	return "", false, fmt.Errorf("cannot find the app folder (public/ and sdk/): run from the project folder or set STUDIO_ROOT")
}

func resolveVersion(root string) string {
	if version != "" {
		return version
	}
	if root != "" {
		var pkg struct {
			Version string `json:"version"`
		}
		if b, err := os.ReadFile(filepath.Join(root, "package.json")); err == nil && json.Unmarshal(b, &pkg) == nil && pkg.Version != "" {
			return pkg.Version
		}
	}
	return "dev"
}

func copyTree(src, dst string) error {
	return filepath.Walk(src, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(src, p)
		target := filepath.Join(dst, rel)
		if info.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		if _, err := os.Stat(target); err == nil {
			return nil // never overwrite
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		return os.WriteFile(target, b, info.Mode().Perm())
	})
}
