package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
)

// The Homebrew formula (Formula/studio-hub.rb) installs the release executable of each platform.
// Its version and the sha256 of every archive are refreshed from the built archives:
//
//	go run ./core/release formula                 dist/release → Formula/studio-hub.rb
//	go run ./core/release formula release         the archives the release job packed
//
// The release workflow runs it after publishing a release and commits the result, so the
// checked-in formula always describes the latest release.

func packageVersion(root string) string {
	var pkg struct {
		Version string `json:"version"`
	}
	b, _ := os.ReadFile(filepath.Join(root, "package.json"))
	json.Unmarshal(b, &pkg)
	return pkg.Version
}

// archiveName is the release archive of one target, as core/release packs it.
func archiveName(version string, t target) string {
	if t.goos == "linux" {
		return fmt.Sprintf("studio-hub-%s-%s.tar.gz", version, t.name)
	}
	return fmt.Sprintf("studio-hub-%s-%s.zip", version, t.name)
}

// archiveSuffix identifies a target's archive in the formula, whatever its version.
func archiveSuffix(t target) string {
	if t.goos == "linux" {
		return "-" + t.name + ".tar.gz"
	}
	return "-" + t.name + ".zip"
}

func targetOfArchive(name string) (target, bool) {
	for _, t := range allTargets {
		if t.goos != "windows" && strings.HasSuffix(name, archiveSuffix(t)) {
			return t, true
		}
	}
	return target{}, false
}

func sha256File(p string) (string, error) {
	f, err := os.Open(p)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// updateFormula rewrites the version line and, for every archive present in dir, the url and
// sha256 of its platform block. A target with no archive keeps its lines (a host-only build).
func updateFormula(formulaPath, dir, version string) error {
	b, err := os.ReadFile(formulaPath)
	if err != nil {
		return err
	}
	lines := strings.Split(string(b), "\n")
	updated := 0
	for i := 0; i < len(lines); i++ {
		line := lines[i]
		trimmed := strings.TrimSpace(line)
		indent := line[:len(line)-len(strings.TrimLeft(line, " \t"))]
		if strings.HasPrefix(trimmed, `version "`) {
			lines[i] = indent + `version "` + version + `"`
			continue
		}
		if !strings.HasPrefix(trimmed, `url "https://github.com/`) {
			continue
		}
		url := strings.TrimSuffix(strings.TrimPrefix(trimmed, `url "`), `"`)
		t, ok := targetOfArchive(path.Base(url))
		if !ok {
			continue
		}
		archive := archiveName(version, t)
		sha, err := sha256File(filepath.Join(dir, archive))
		if os.IsNotExist(err) {
			fmt.Printf("▸ formula: no %s, leaving %s as it is\n", archive, t.name)
			continue
		}
		if err != nil {
			return err
		}
		// Keep the URL's shape but name this version: .../download/v<version>/<archive>.
		base := url[:strings.LastIndex(url, "/")+1]
		if i := strings.Index(url, "/download/"); i >= 0 {
			base = url[:i+len("/download/")] + "v" + version + "/"
		}
		lines[i] = indent + `url "` + base + archive + `"`
		if i+1 < len(lines) && strings.HasPrefix(strings.TrimSpace(lines[i+1]), `sha256 "`) {
			lines[i+1] = indent + `sha256 "` + sha + `"`
		} else {
			lines = slices.Insert(lines, i+1, indent+`sha256 "`+sha+`"`)
			i++
		}
		updated++
	}
	if updated == 0 {
		return fmt.Errorf("no studio-hub-%s archive in %s", version, dir)
	}
	if err := os.WriteFile(formulaPath, []byte(strings.Join(lines, "\n")), 0o644); err != nil {
		return err
	}
	fmt.Printf("▸ formula: %d archives → %s\n", updated, formulaPath)
	return nil
}

func formulaCommand(args []string) {
	fs := flag.NewFlagSet("formula", flag.ExitOnError)
	versionFlag := fs.String("version", "", "version (default: package.json)")
	formulaFlag := fs.String("formula", filepath.Join("Formula", "studio-hub.rb"), "formula file")
	fs.Parse(args)
	dir := "dist/release"
	if fs.NArg() > 0 {
		dir = fs.Arg(0)
	}
	root, err := os.Getwd()
	if err != nil {
		die("%v", err)
	}
	version := *versionFlag
	if version == "" {
		version = packageVersion(root)
	}
	if version == "" {
		die("no version: set --version or package.json")
	}
	if err := updateFormula(*formulaFlag, dir, version); err != nil {
		die("formula: %v", err)
	}
}
