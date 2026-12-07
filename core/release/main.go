// Command release builds the single-executable releases of Studio Hub: the Go core with the app (UI,
// extensions, SDK runtimes, bundled files) embedded, cross-compiled for every target, packaged with a
// QUICKSTART and a .sha256 file.
//
//	go run ./core/release                       all targets → dist/release/
//	go run ./core/release --targets host --smoke   this machine only, then smoke-test it
//	go run ./core/release --targets macos-arm64,windows-amd64
//	go run ./core/release smoke dist/release/studio-hub-1.0.0-macos-arm64/studio-hub
//	go run ./core/release pack release                    archive downloaded build folders (release job)
//	go run ./core/release formula release                 refresh the Homebrew formula from the archives
//
// No cgo: every target builds from any OS.
package main

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"
)

type target struct{ name, goos, goarch string }

var allTargets = []target{
	{"macos-arm64", "darwin", "arm64"},
	{"macos-amd64", "darwin", "amd64"},
	{"windows-amd64", "windows", "amd64"},
	{"linux-amd64", "linux", "amd64"},
	{"linux-arm64", "linux", "arm64"},
}

func hostTarget() string {
	osName := map[string]string{"darwin": "macos"}[runtime.GOOS]
	if osName == "" {
		osName = runtime.GOOS
	}
	return osName + "-" + runtime.GOARCH
}

func die(format string, a ...any) {
	fmt.Fprintf(os.Stderr, "✖ "+format+"\n", a...)
	os.Exit(1)
}

func main() {
	if len(os.Args) > 2 && os.Args[1] == "smoke" {
		if !smoke(os.Args[2]) {
			os.Exit(1)
		}
		return
	}
	if len(os.Args) > 2 && os.Args[1] == "pack" {
		if err := packDir(os.Args[2]); err != nil {
			die("pack: %v", err)
		}
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "formula" {
		formulaCommand(os.Args[2:])
		return
	}
	targetsFlag := flag.String("targets", "all", `"all", "host" or a comma-separated list (`+names()+`)`)
	versionFlag := flag.String("version", "", "version (default: package.json)")
	doSmoke := flag.Bool("smoke", false, "smoke-test the executable built for this machine")
	noArchives := flag.Bool("no-archives", false, "leave the built folders as-is (CI uploads them as artifacts)")
	out := flag.String("out", "dist/release", "output folder")
	flag.Parse()

	root, err := os.Getwd()
	if err != nil || !exists(filepath.Join(root, "go.mod")) || !exists(filepath.Join(root, "public", "index.html")) {
		die("run from the project folder (go run ./core/release)")
	}
	version := *versionFlag
	if version == "" {
		version = packageVersion(root)
	}
	if version == "" {
		die("no version: set --version or package.json")
	}
	if ref := os.Getenv("GITHUB_REF_NAME"); strings.HasPrefix(os.Getenv("GITHUB_REF"), "refs/tags/v") && ref != "v"+version {
		die("tag %s does not match version %s", ref, version)
	}

	var targets []target
	switch *targetsFlag {
	case "all":
		targets = allTargets
	case "host":
		*targetsFlag = hostTarget()
		fallthrough
	default:
		for _, n := range strings.Split(*targetsFlag, ",") {
			i := slices.IndexFunc(allTargets, func(t target) bool { return t.name == strings.TrimSpace(n) })
			if i < 0 {
				die("unknown target %q (%s)", n, names())
			}
			targets = append(targets, allTargets[i])
		}
	}

	payload := filepath.Join(root, "core", "payload", "app.tar.gz")
	n, size, err := writePayload(root, payload)
	if err != nil {
		die("payload: %v", err)
	}
	fmt.Printf("▸ payload: %d files, %.1f MB → %s\n", n, float64(size)/1e6, rel(root, payload))

	outDir := filepath.Join(root, *out)
	var hostExe string
	for _, t := range targets {
		name := fmt.Sprintf("studio-hub-%s-%s", version, t.name)
		stage := filepath.Join(outDir, name)
		os.RemoveAll(stage)
		exe := "studio-hub"
		if t.goos == "windows" {
			exe += ".exe"
		}
		cmd := exec.Command("go", "build", "-tags", "payload", "-trimpath", "-ldflags", "-s -w -X main.version="+version, "-o", filepath.Join(stage, exe), "./core/studio-hub")
		cmd.Env = append(os.Environ(), "GOOS="+t.goos, "GOARCH="+t.goarch, "CGO_ENABLED=0")
		cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
		start := time.Now()
		if err := cmd.Run(); err != nil {
			die("build %s: %v", t.name, err)
		}
		st, _ := os.Stat(filepath.Join(stage, exe))
		fmt.Printf("▸ %s: %s (%.1f MB, %s)\n", t.name, rel(root, filepath.Join(stage, exe)), float64(st.Size())/1e6, time.Since(start).Round(100*time.Millisecond))
		os.WriteFile(filepath.Join(stage, "QUICKSTART.txt"), []byte(quickstart(version, t, exe)), 0o644)
		if !*noArchives {
			archive, err := pack(outDir, name, t.goos)
			if err != nil {
				die("package %s: %v", t.name, err)
			}
			fmt.Printf("  → %s\n", rel(root, archive))
		}
		if t.name == hostTarget() {
			hostExe = filepath.Join(stage, exe)
		}
	}
	if *doSmoke {
		if hostExe == "" {
			die("--smoke needs the target for this machine (%s)", hostTarget())
		}
		if !smoke(hostExe) {
			os.Exit(1)
		}
	}
}

func names() string {
	n := []string{}
	for _, t := range allTargets {
		n = append(n, t.name)
	}
	return strings.Join(n, ", ")
}

func exists(p string) bool { _, err := os.Stat(p); return err == nil }

func rel(root, p string) string {
	if r, err := filepath.Rel(root, p); err == nil {
		return r
	}
	return p
}

// writePayload archives what a release needs at run time. Reproducible: sorted, fixed times and owners.
func writePayload(root, dst string) (files int, size int64, err error) {
	type entry struct{ src, name string }
	var list []entry
	// The gst engine's bin/ is built on this machine (install.mjs) and gitignored; a release must never
	// carry the builder's host binary under every target's payload.
	gstBin := filepath.ToSlash(filepath.Join(root, "ext", "gst", "bin"))
	skip := func(p, name string) bool {
		if name == "node_modules" { // only the vendored browser/Node packages ship
			return !strings.HasSuffix(filepath.ToSlash(p), "public/vendor/node_modules")
		}
		slash := filepath.ToSlash(p)
		if slash == gstBin || strings.HasPrefix(slash, gstBin+"/") {
			return true
		}
		return strings.HasPrefix(name, ".") || name == "__pycache__"
	}
	add := func(dir, as string) error {
		return filepath.WalkDir(filepath.Join(root, dir), func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if skip(p, d.Name()) && p != filepath.Join(root, dir) {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			if d.Type().IsRegular() {
				r, _ := filepath.Rel(filepath.Join(root, dir), p)
				list = append(list, entry{p, filepath.ToSlash(filepath.Join(as, r))})
			}
			return nil
		})
	}
	for _, d := range [][2]string{
		{"public", "public"},
		{"ext", "ext"},
		{"sdk/node", "sdk/node"},
		{"files/ograf/graphics", "files/ograf/graphics"},           // seeded into the working folder's files/ on first start
		{"files/ograf/paper-shaders", "files/ograf/paper-shaders"}, // the Paper Shaders graphics collection
	} {
		if err := add(d[0], d[1]); err != nil {
			return 0, 0, err
		}
	}
	slices.SortFunc(list, func(a, b entry) int { return strings.Compare(a.name, b.name) })
	var buf bytes.Buffer
	gz, _ := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	tw := tar.NewWriter(gz)
	epoch := time.Unix(0, 0)
	for _, e := range list {
		st, err := os.Stat(e.src)
		if err != nil {
			return 0, 0, err
		}
		mode := int64(0o644)
		if st.Mode()&0o111 != 0 {
			mode = 0o755
		}
		if err := tw.WriteHeader(&tar.Header{Name: e.name, Mode: mode, Size: st.Size(), ModTime: epoch, Typeflag: tar.TypeReg, Format: tar.FormatPAX}); err != nil {
			return 0, 0, err
		}
		f, err := os.Open(e.src)
		if err != nil {
			return 0, 0, err
		}
		_, err = io.Copy(tw, f)
		f.Close()
		if err != nil {
			return 0, 0, err
		}
	}
	tw.Close()
	gz.Close()
	return len(list), int64(buf.Len()), os.WriteFile(dst, buf.Bytes(), 0o644)
}

// pack makes <name>.zip (macOS, Windows) or <name>.tar.gz (Linux: keeps the executable bit) and its .sha256.
func pack(outDir, name, goos string) (string, error) {
	stage := filepath.Join(outDir, name)
	var archive string
	var buf bytes.Buffer
	entries, err := os.ReadDir(stage)
	if err != nil {
		return "", err
	}
	if goos == "linux" {
		archive = filepath.Join(outDir, name+".tar.gz")
		gz := gzip.NewWriter(&buf)
		tw := tar.NewWriter(gz)
		for _, e := range entries {
			b, _ := os.ReadFile(filepath.Join(stage, e.Name()))
			info, _ := e.Info()
			tw.WriteHeader(&tar.Header{Name: name + "/" + e.Name(), Mode: int64(info.Mode().Perm()), Size: int64(len(b)), ModTime: info.ModTime(), Typeflag: tar.TypeReg})
			tw.Write(b)
		}
		tw.Close()
		gz.Close()
	} else {
		archive = filepath.Join(outDir, name+".zip")
		zw := zip.NewWriter(&buf)
		for _, e := range entries {
			b, _ := os.ReadFile(filepath.Join(stage, e.Name()))
			info, _ := e.Info()
			h, _ := zip.FileInfoHeader(info)
			h.Name = name + "/" + e.Name()
			h.Method = zip.Deflate
			w, err := zw.CreateHeader(h)
			if err != nil {
				return "", err
			}
			w.Write(b)
		}
		zw.Close()
	}
	if err := os.WriteFile(archive, buf.Bytes(), 0o644); err != nil {
		return "", err
	}
	sum := sha256.Sum256(buf.Bytes())
	return archive, os.WriteFile(archive+".sha256", []byte(hex.EncodeToString(sum[:])+"  "+filepath.Base(archive)+"\n"), 0o644)
}

// packDir archives the staged build folders downloaded from CI artifacts, leaving only the release
// archives (and their checksums) behind for the release job to publish.
func packDir(dir string) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	found := 0
	for _, e := range entries {
		if !e.IsDir() || !strings.HasPrefix(e.Name(), "studio-hub-") {
			continue
		}
		var goos string
		for _, t := range allTargets {
			if strings.HasSuffix(e.Name(), "-"+t.name) {
				goos = t.goos
				break
			}
		}
		if goos == "" {
			continue
		}
		archive, err := pack(dir, e.Name(), goos)
		if err != nil {
			return err
		}
		fmt.Printf("▸ %s\n", rel(dir, archive))
		if err := os.RemoveAll(filepath.Join(dir, e.Name())); err != nil {
			return err
		}
		found++
	}
	if found == 0 {
		return fmt.Errorf("no staged builds found in %s", dir)
	}
	return nil
}

func quickstart(version string, t target, exe string) string {
	run := "./" + exe
	if t.goos == "windows" {
		run = exe
	}
	notes := map[string]string{
		"darwin": `First start on macOS
  The app is ad-hoc signed, not notarized. If macOS refuses to open it after downloading, run once:
    xattr -d com.apple.quarantine ./studio-hub`,
		"windows": `First start on Windows
  The app is not code-signed. If SmartScreen warns, choose "More info" → "Run anyway".
  Allow it through the firewall so other computers (and NATS clients) can reach it.`,
		"linux": "Linux\n  A static executable: no glibc version requirements.",
	}[t.goos]
	return fmt.Sprintf(`Studio Hub %s (%s)
One executable: the hub core, its NATS server (with JetStream) and the app are all inside.

  %-28s start on http://localhost:8080, NATS on port 4222
  %-28s another port
  %-28s where layouts and settings are saved (default ./data)
  %-28s uploads and the bundled OGraf graphics (default ./files)
  %-28s accept leafnode links from other hubs
  %-28s link to another hub (it runs with --leaf-port 7422)
  %-28s all options

Then open http://localhost:8080 (or http://<this-computer>:8080 from other machines).

Extensions
  JavaScript extensions (the bundled ones) need Node.js 22 or newer: install it from nodejs.org, or put a
  node executable next to studio-hub, or set STUDIO_NODE. Compiled extensions need nothing.
  %-28s copy the bundled extensions to customise them

Folders created next to where you start it
  data/   layouts, settings, extension state     files/  uploads and the bundled OGraf graphics (copied on first start)
  nats/   JetStream working folder

%s
`, version, t.name,
		run, run+" --port 8090", run+" --data ./data", run+" --files ./files", run+" --leaf-port 7422",
		run+" --leaf nats-leaf://host:7422", run+" --help", run+" --export-ext ./ext", notes)
}
