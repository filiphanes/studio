// Example Studio Hub backend in Go. Build it into the extension folder:
//
//	go build -o sdk/examples/go-hello/bin/go-hello ./sdk/examples/go-hello
//
// (on Windows: bin/go-hello.exe). For several platforms, build one binary each and map them in the manifest:
// "command": { "darwin-arm64": "bin/go-hello-mac", "windows-amd64": "bin/go-hello.exe", "linux": "bin/go-hello-linux" }.
package main

import (
	"encoding/json"
	"sync"

	"studiohub/sdk/go/studioext"
)

func main() {
	studioext.Run(func(ext *studioext.Ext) (func(), error) {
		var cfg struct {
			Greeting string `json:"greeting"`
		}
		json.Unmarshal(ext.Config, &cfg)
		var mu sync.Mutex
		count := 0
		ext.Get("go-hello.count", &count)
		ext.Log.Printf("%s from Go, count=%d", cfg.Greeting, count)

		ext.Subscribe("go-hello.cmd.bump", func(data json.RawMessage, _, _ string) {
			n := 1
			json.Unmarshal(data, &n)
			mu.Lock()
			count += n
			c := count
			mu.Unlock()
			ext.Put("go-hello.count", c)
		})
		// An operator action: the record is only its shortcut metadata; the backend executes
		// actions.go-hello.bump. Title and description are locale keys in locales/<lang>.json.
		ext.Subscribe("actions.go-hello.bump", func(data json.RawMessage, subject, reply string) { ext.Publish("go-hello.cmd.bump", 1) })
		ext.RegisterAction(map[string]any{"id": "bump", "keys": []string{}})
		ext.Serve("go-hello.ping", func(data json.RawMessage, _ string) (any, error) {
			mu.Lock()
			defer mu.Unlock()
			return map[string]any{"pong": data, "runtime": "go", "count": count}, nil
		})
		// Errors travel as standard NATS service errors (code + description).
		ext.Serve("go-hello.div", func(data json.RawMessage, _ string) (any, error) {
			var in struct{ A, B float64 }
			json.Unmarshal(data, &in)
			if in.B == 0 {
				return nil, &studioext.Error{Code: 400, Message: "division by zero"}
			}
			return in.A / in.B, nil
		})
		return func() { ext.Log.Print("bye from Go") }, nil
	})
}
