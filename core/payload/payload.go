// Package payload holds the app files (public/, ext/, sdk/, bundled files/) that a release executable
// carries. `go build -tags payload` embeds app.tar.gz (written by core/release); without the tag the hub runs
// from a checkout and Archive is nil.
package payload

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Archive is the embedded app.tar.gz, or nil.
var Archive []byte

// Unpack extracts the archive into <cacheBase>/<version>-<hash> once and returns that folder.
func Unpack(cacheBase, version string) (string, error) {
	sum := sha256.Sum256(Archive)
	root := filepath.Join(cacheBase, version+"-"+hex.EncodeToString(sum[:6]))
	if _, err := os.Stat(filepath.Join(root, ".complete")); err == nil {
		return root, nil
	}
	tmp := fmt.Sprintf("%s.tmp-%d", root, os.Getpid())
	os.RemoveAll(tmp)
	if err := extract(tmp); err != nil {
		os.RemoveAll(tmp)
		return "", err
	}
	os.WriteFile(filepath.Join(tmp, ".complete"), []byte(time.Now().UTC().Format(time.RFC3339)), 0o644)
	if err := os.Rename(tmp, root); err != nil {
		os.RemoveAll(tmp) // another process won the race
		if _, err := os.Stat(filepath.Join(root, ".complete")); err != nil {
			return "", err
		}
	}
	return root, nil
}

func extract(dst string) error {
	gz, err := gzip.NewReader(bytes.NewReader(Archive))
	if err != nil {
		return err
	}
	tr := tar.NewReader(gz)
	for {
		h, err := tr.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		name := filepath.FromSlash(h.Name)
		if strings.Contains(h.Name, "..") || filepath.IsAbs(name) {
			return fmt.Errorf("bad path in payload: %s", h.Name)
		}
		p := filepath.Join(dst, name)
		switch h.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(p, 0o755); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				return err
			}
			f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, os.FileMode(h.Mode)&0o777|0o600)
			if err != nil {
				return err
			}
			if _, err := io.Copy(f, tr); err != nil {
				f.Close()
				return err
			}
			if err := f.Close(); err != nil {
				return err
			}
		}
	}
}
