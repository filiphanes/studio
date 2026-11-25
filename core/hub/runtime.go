package hub

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

// How an extension backend is started. The manifest's "backend" is one of:
//
//	"backend.js"                       Node (.js .mjs .cjs) through sdk/node/host.js: the classic ctx API
//	"backend.py"                       Python 3 (any NATS client, e.g. nats-py, speaks the backend contract)
//	"bin/driver"                       any executable inside the extension folder
//	{ "command": "bin/driver" | "deno" | { "darwin-arm64": "bin/drv-mac", "windows": "bin/drv.exe", … },
//	  "args": ["--fast"], "entry": "main.ts" }
//
// A command with a path separator is relative to the extension folder; a bare name is looked up on PATH.
// Platform keys: <os>-<arch> and <os> (os: darwin|macos, linux, windows; arch: arm64, amd64), then "*".

type launchSpec struct {
	Runtime string // node | python | exec
	Path    string // executable
	Args    []string
	Entry   string // absolute script/executable inside the extension (never served over HTTP)
}

func platformKeys() []string {
	osName, arch := runtime.GOOS, runtime.GOARCH
	keys := []string{osName + "-" + arch}
	if osName == "darwin" {
		keys = append(keys, "macos-"+arch)
	}
	keys = append(keys, osName)
	if osName == "darwin" {
		keys = append(keys, "macos")
	}
	return append(keys, "*")
}

// inside resolves rel against dir and refuses anything outside it.
func inside(dir, rel string) (string, error) {
	abs := filepath.Join(dir, filepath.FromSlash(rel))
	if r, err := filepath.Rel(dir, abs); err != nil || r == "." || strings.HasPrefix(r, "..") {
		return "", fmt.Errorf("%q is outside the extension folder", rel)
	}
	return abs, nil
}

func resolveBackend(cfg *Config, ext *extension) (*launchSpec, error) {
	raw := ext.manifest.Backend
	var entry string
	if json.Unmarshal(raw, &entry) == nil {
		if entry == "" {
			return nil, fmt.Errorf(`"backend" is empty`)
		}
		return scriptSpec(cfg, ext, entry, nil)
	}
	var obj struct {
		Command json.RawMessage `json:"command"`
		Args    []string        `json:"args"`
		Entry   string          `json:"entry"`
	}
	if err := json.Unmarshal(raw, &obj); err != nil {
		return nil, fmt.Errorf(`"backend" must be a file name or { "command", "args" }`)
	}
	if len(obj.Command) == 0 {
		if obj.Entry == "" {
			return nil, fmt.Errorf(`"backend" needs a "command" or an "entry"`)
		}
		return scriptSpec(cfg, ext, obj.Entry, obj.Args)
	}
	var command string
	if json.Unmarshal(obj.Command, &command) != nil {
		var byPlatform map[string]string
		if err := json.Unmarshal(obj.Command, &byPlatform); err != nil {
			return nil, fmt.Errorf(`"backend.command" must be a string or a map of platforms`)
		}
		for _, k := range platformKeys() {
			if c := byPlatform[k]; c != "" {
				command = c
				break
			}
		}
		if command == "" {
			return nil, fmt.Errorf("no backend command for %s-%s", runtime.GOOS, runtime.GOARCH)
		}
	}
	spec := &launchSpec{Runtime: "exec", Args: obj.Args}
	if strings.ContainsAny(command, `/\`) {
		abs, err := inside(ext.dirPath, command)
		if err != nil {
			return nil, err
		}
		if runtime.GOOS == "windows" && filepath.Ext(abs) == "" {
			if _, err := os.Stat(abs + ".exe"); err == nil {
				abs += ".exe"
			}
		}
		if _, err := os.Stat(abs); err != nil {
			return nil, fmt.Errorf("backend not found: %s", command)
		}
		spec.Path, spec.Entry = abs, abs
	} else {
		p, err := exec.LookPath(command)
		if err != nil {
			return nil, fmt.Errorf("%q not found on PATH", command)
		}
		spec.Path = p
	}
	if obj.Entry != "" {
		abs, err := inside(ext.dirPath, obj.Entry)
		if err != nil {
			return nil, err
		}
		spec.Entry = abs
		spec.Args = append([]string{abs}, spec.Args...)
	}
	return spec, nil
}

func scriptSpec(cfg *Config, ext *extension, entry string, args []string) (*launchSpec, error) {
	abs, err := inside(ext.dirPath, entry)
	if err != nil {
		return nil, err
	}
	if st, err := os.Stat(abs); err != nil || st.IsDir() {
		return nil, fmt.Errorf("backend not found: %s", entry)
	}
	switch strings.ToLower(filepath.Ext(abs)) {
	case ".js", ".mjs", ".cjs":
		node, err := findNode(cfg.NodeBin)
		if err != nil {
			return nil, err
		}
		host := filepath.Join(cfg.Root, "sdk", "node", "host.js")
		return &launchSpec{Runtime: "node", Path: node, Args: append([]string{host}, args...), Entry: abs}, nil
	case ".py":
		py, err := findPython(cfg.PythonBin)
		if err != nil {
			return nil, err
		}
		return &launchSpec{Runtime: "python", Path: py, Args: append([]string{"-u", abs}, args...), Entry: abs}, nil
	default:
		return &launchSpec{Runtime: "exec", Path: abs, Args: args, Entry: abs}, nil
	}
}

// findNode: the configured node (STUDIO_NODE), one next to the hub executable, or node on PATH. Only JS
// extensions need it.
func findNode(configured string) (string, error) {
	if configured != "" {
		return configured, nil
	}
	name := "node"
	if runtime.GOOS == "windows" {
		name = "node.exe"
	}
	if exe, err := os.Executable(); err == nil {
		for _, p := range []string{filepath.Join(filepath.Dir(exe), name), filepath.Join(filepath.Dir(exe), "node", "bin", name), filepath.Join(filepath.Dir(exe), "node", name)} {
			if st, err := os.Stat(p); err == nil && !st.IsDir() {
				return p, nil
			}
		}
	}
	if p, err := exec.LookPath("node"); err == nil {
		return p, nil
	}
	return "", fmt.Errorf("Node.js is needed for JavaScript extensions: install Node 22+ or set STUDIO_NODE")
}

// findPython: the configured python (STUDIO_PYTHON), or python3 / python / py on PATH.
func findPython(configured string) (string, error) {
	if configured != "" {
		return configured, nil
	}
	for _, name := range []string{"python3", "python", "py"} {
		if p, err := exec.LookPath(name); err == nil {
			return p, nil
		}
	}
	return "", fmt.Errorf("Python 3 is needed for Python extensions: install it or set STUDIO_PYTHON")
}
