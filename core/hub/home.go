package hub

import (
	"io"
	"os"
	"path/filepath"
	"strings"
)

func exists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	st, _ := in.Stat()
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, st.Mode().Perm())
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

// SeedFiles copies files shipped with the app from src into the files folder dst without overwriting, once per
// build (a hidden marker records which). A no-op when src is dst (running from a checkout).
func SeedFiles(src, dst, id string) (int, error) {
	as, _ := filepath.Abs(src)
	ad, _ := filepath.Abs(dst)
	if as == ad || !exists(src) {
		return 0, nil
	}
	marker := filepath.Join(dst, ".seeded")
	if b, err := os.ReadFile(marker); err == nil && strings.TrimSpace(string(b)) == id {
		return 0, nil
	}
	copied := 0
	var walk func(from, to string) error
	walk = func(from, to string) error {
		entries, err := os.ReadDir(from)
		if err != nil {
			return err
		}
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), ".") {
				continue
			}
			s, d := filepath.Join(from, e.Name()), filepath.Join(to, e.Name())
			if e.IsDir() {
				if err := walk(s, d); err != nil {
					return err
				}
			} else if e.Type().IsRegular() && !exists(d) {
				if err := copyFile(s, d); err != nil {
					return err
				}
				copied++
			}
		}
		return nil
	}
	if err := walk(src, dst); err != nil {
		return copied, err
	}
	os.MkdirAll(dst, 0o755)
	return copied, os.WriteFile(marker, []byte(id+"\n"), 0o644)
}
