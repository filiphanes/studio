package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"syscall"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"
)

func freePort() int {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 18080
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

// smoke starts a built executable in an empty folder and checks what a fresh install must do: serve the UI,
// unpack and seed the bundled files, run the bundled extension backends (needs Node.js), answer the OGraf
// API, carry bus and KV traffic over the WebSocket listener browsers use, and stop cleanly.
func smoke(exe string) bool {
	exe, _ = filepath.Abs(exe)
	home, _ := os.MkdirTemp("", "studio-smoke-")
	defer os.RemoveAll(home)
	port := freePort()
	base := fmt.Sprintf("http://127.0.0.1:%d", port)
	fmt.Printf("▸ smoke test: %s --port %d (in %s)\n", filepath.Base(exe), port, home)
	cmd := exec.Command(exe, "--port", fmt.Sprint(port), "--nats-port", "-1", "--nats-ws-port", "-1")
	cmd.Dir = home
	cmd.Env = append(os.Environ(), "STUDIO_MDNS=0", "STUDIO_CACHE="+filepath.Join(home, "cache"))
	logFile, _ := os.Create(filepath.Join(home, "hub.log"))
	cmd.Stdout, cmd.Stderr = logFile, logFile
	if err := cmd.Start(); err != nil {
		fmt.Println("  ✖ start:", err)
		return false
	}
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	ok := true
	check := func(name string, pass bool, detail string) {
		mark := "✔"
		if !pass {
			mark, ok = "✖", false
		}
		if detail != "" {
			detail = ": " + detail
		}
		fmt.Printf("  %s %s%s\n", mark, name, detail)
	}
	getJSON := func(p string, v any) error {
		res, err := http.Get(base + p)
		if err != nil {
			return err
		}
		defer res.Body.Close()
		return json.NewDecoder(res.Body).Decode(v)
	}

	var info struct {
		Version  string `json:"version"`
		Packaged bool   `json:"packaged"`
		Nats     struct {
			Bucket        string `json:"bucket"`
			WebsocketPort int    `json:"websocketPort"`
		} `json:"nats"`
	}
	started := false
	for t := time.Now(); time.Since(t) < 60*time.Second; time.Sleep(300 * time.Millisecond) {
		select {
		case err := <-exited:
			check("startup", false, fmt.Sprintf("exited early: %v", err))
			dumpLog(home)
			return false
		default:
		}
		if getJSON("/api/info", &info) == nil {
			started = true
			break
		}
	}
	check("hub answers /api/info", started && info.Nats.Bucket != "", "v"+info.Version)
	ws := fmt.Sprintf("ws://127.0.0.1:%d", info.Nats.WebsocketPort)
	check("/api/info names the WebSocket port", info.Nats.WebsocketPort > 0, ws)
	check("runs from the embedded app", info.Packaged, "")
	for _, p := range []string{"/", "/worship", "/shell.js", "/vendor/van-1.6.1.js"} {
		res, err := http.Get(base + p)
		check("GET "+p, err == nil && res.StatusCode == 200, "")
		if res != nil {
			io.Copy(io.Discard, res.Body)
			res.Body.Close()
		}
	}
	seeded, _ := filepath.Glob(filepath.Join(home, "files", "ograf", "graphics", "*"))
	paper, _ := filepath.Glob(filepath.Join(home, "files", "ograf", "paper-shaders", "*"))
	check("bundled files seeded into ./files", len(seeded) > 0 && len(paper) > 0, fmt.Sprintf("%d graphics, %d paper-shaders", len(seeded), len(paper)))

	_, nodeErr := exec.LookPath("node")
	if nodeErr != nil && os.Getenv("STUDIO_NODE") == "" {
		fmt.Println("  – node not found: skipping the extension backend checks")
	} else {
		// Extension status records are KV entries (ext.<id>); read them like any NATS client would.
		status := func(id string) string {
			nc, err := nats.Connect(ws, nats.Timeout(3*time.Second))
			if err != nil {
				return "?"
			}
			defer nc.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			js, _ := jetstream.New(nc)
			kv, err := js.KeyValue(ctx, "studio")
			if err != nil {
				return "?"
			}
			e, err := kv.Get(ctx, "ext."+id)
			if err != nil {
				return "?"
			}
			var rec struct{ Status string }
			json.Unmarshal(e.Value(), &rec)
			return rec.Status
		}
		var rundown, ograf string
		for t := time.Now(); time.Since(t) < 20*time.Second; time.Sleep(300 * time.Millisecond) {
			if rundown, ograf = status("rundown"), status("ograf"); rundown == "running" && ograf == "running" {
				break
			}
		}
		check("extension backends running (Node)", rundown == "running" && ograf == "running", "rundown="+rundown+" ograf="+ograf)
		var graphics struct {
			Graphics []any `json:"graphics"`
		}
		getJSON("/ograf/v1/graphics", &graphics)
		check("OGraf Server API with the bundled graphics", len(graphics.Graphics) > 0, fmt.Sprintf("%d graphics", len(graphics.Graphics)))
	}

	// Browsers speak NATS over WebSocket straight to the listener from /api/info: do the same with nats.go.
	nc, err := nats.Connect(ws, nats.Timeout(5*time.Second))
	if err != nil {
		check("NATS over WebSocket (direct)", false, err.Error())
	} else {
		sub, _ := nc.SubscribeSync("smoke.>")
		nc.Publish("smoke.ping", []byte(`{"n":1}`))
		msg, err := sub.NextMsg(3 * time.Second)
		check("NATS over WebSocket (direct): pub/sub", err == nil && string(msg.Data) == `{"n":1}`, "")
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		js, _ := jetstream.New(nc)
		kvOK := false
		if kv, err := js.KeyValue(ctx, "studio"); err == nil {
			w, _ := kv.Watch(ctx, "smoke.*")
			kv.Put(ctx, "smoke.k", []byte(`"v"`))
			for e := range w.Updates() {
				if e != nil && e.Key() == "smoke.k" {
					kvOK = true
					break
				}
			}
			if e, err := kv.Get(ctx, "layout.worship"); err != nil || len(e.Value()) == 0 {
				kvOK = false
			}
		}
		cancel()
		check("JetStream KV over WebSocket: put, watch, default layouts", kvOK, "")
		nc.Close()
	}

	if runtime.GOOS == "windows" {
		cmd.Process.Kill()
	} else {
		cmd.Process.Signal(syscall.SIGINT)
	}
	select {
	case <-exited:
		check("stops on request", true, "")
	case <-time.After(10 * time.Second):
		cmd.Process.Kill()
		check("stops on request", false, "still running after 10 s")
	}
	if !ok {
		dumpLog(home)
	}
	return ok
}

func dumpLog(home string) {
	b, _ := os.ReadFile(filepath.Join(home, "hub.log"))
	fmt.Println("---- hub log ----")
	os.Stdout.Write(b)
}
