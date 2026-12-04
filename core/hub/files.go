package hub

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/nats-io/nats.go"
)

// File storage: one folder per namespace (extension id or "shared") under the files folder, served at
// /files/<ns>/… (GET with Range/ETag, HEAD, PUT, DELETE, PATCH {"name"} to rename in place, JSON directory listings).
// An extension that declares `files.managed` folders limits renames and deletes by other clients to them (mayChange).
// Every write, delete or rename is announced as the event event.<ns>.file ({ data: { op, path, from? } }, see
// events.go). Same behavior as server/files.js, which Node backends use as ctx.files.

var nsRe = regexp.MustCompile(`(?i)^[a-z0-9][a-z0-9_-]{0,63}$`)

type FileStore struct {
	root        string
	maxBytes    int64
	nc          *nats.Conn
	isNamespace func(string) bool
	// managed is the manifest's files.managed of a namespace (nil: no rule); ownerToken the token of its backend.
	managed    func(ns string) (folders []string, declared bool)
	ownerToken func(ns string) string
}

// FilesTokenHeader carries a backend's STUDIO_FILES_TOKEN (sdk/node/files.js sends it for its own namespace).
const FilesTokenHeader = "x-studio-files-token"

// mayChange: a rename or a delete of clean (a path in ns) is allowed when the extension declares no managed
// folders, when clean is inside one of them (never the folder itself), or when the request carries the
// namespace's backend token. Every other client gets 403, so a managed namespace cannot be changed outside its
// folders through this API, whatever a panel offers.
func (s *FileStore) mayChange(r *http.Request, ns, clean string) error {
	if s.managed == nil {
		return nil
	}
	folders, declared := s.managed(ns)
	if !declared {
		return nil
	}
	for _, f := range folders {
		f = strings.Trim(f, "/")
		if f != "" && strings.HasPrefix(clean, f+"/") {
			return nil
		}
	}
	if s.ownerToken != nil {
		if got := r.Header.Get(FilesTokenHeader); got != "" && hmac.Equal([]byte(got), []byte(s.ownerToken(ns))) {
			return nil
		}
	}
	return ferr(403, "only files inside "+strings.Join(folders, ", ")+" can be renamed or deleted here")
}

// checkChange resolves rel and applies mayChange.
func (s *FileStore) checkChange(r *http.Request, ns, rel string) error {
	_, clean, err := s.resolve(ns, rel)
	if err != nil {
		return err
	}
	return s.mayChange(r, ns, clean)
}

type fileError struct {
	status int
	msg    string
}

func (e *fileError) Error() string { return e.msg }

func ferr(status int, msg string) error { return &fileError{status, msg} }

func fileURL(ns, rel string) string {
	segs := []string{}
	for _, s := range strings.Split(rel, "/") {
		if s != "" {
			segs = append(segs, encodeURIComponent(s))
		}
	}
	return "/files/" + ns + "/" + strings.Join(segs, "/")
}

// encodeURIComponent matches JavaScript's (spaces as %20, keeps A-Z a-z 0-9 - _ . ! ~ * ' ( )).
func encodeURIComponent(s string) string {
	var b strings.Builder
	for _, c := range []byte(s) {
		if c < 0x80 && (unicode.IsLetter(rune(c)) || unicode.IsDigit(rune(c)) || strings.IndexByte("-_.!~*'()", c) >= 0) {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

func (s *FileStore) resolve(ns, rel string) (abs, clean string, err error) {
	if !nsRe.MatchString(ns) || !s.isNamespace(ns) {
		return "", "", ferr(404, fmt.Sprintf("unknown file namespace %q", ns))
	}
	segs := []string{}
	for _, seg := range strings.Split(strings.ReplaceAll(rel, `\`, "/"), "/") {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." || strings.HasPrefix(seg, ".") || strings.ContainsRune(seg, 0) {
			return "", "", ferr(400, "invalid path")
		}
		segs = append(segs, seg)
	}
	return filepath.Join(append([]string{s.root, ns}, segs...)...), strings.Join(segs, "/"), nil
}

type fileEntry struct {
	Name  string `json:"name"`
	Path  string `json:"path"`
	Type  string `json:"type"`
	Size  int64  `json:"size"`
	Mtime int64  `json:"mtime"`
	URL   string `json:"url"`
}

func (s *FileStore) list(ns, dir string) ([]fileEntry, error) {
	abs, rel, err := s.resolve(ns, dir)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(abs)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return []fileEntry{}, nil // a folder nobody has written to yet
		}
		if st, e := os.Stat(abs); e == nil && !st.IsDir() {
			return nil, ferr(400, "not a directory")
		}
		return nil, err
	}
	out := []fileEntry{}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".") {
			continue
		}
		st, err := os.Stat(filepath.Join(abs, e.Name()))
		if err != nil || !(st.Mode().IsRegular() || st.IsDir()) {
			continue
		}
		p := e.Name()
		if rel != "" {
			p = rel + "/" + e.Name()
		}
		fe := fileEntry{Name: e.Name(), Path: p, Type: "file", Size: st.Size(), Mtime: st.ModTime().UnixMilli(), URL: fileURL(ns, p)}
		if st.IsDir() {
			fe.Type, fe.Size, fe.URL = "dir", 0, fe.URL+"/"
		}
		out = append(out, fe)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Type != out[j].Type {
			return out[i].Type == "dir"
		}
		return naturalLess(out[i].Name, out[j].Name)
	})
	return out, nil
}

// naturalLess orders names like localeCompare(…, { numeric: true }): case-insensitive, digit runs by value.
func naturalLess(a, b string) bool {
	ar, br := []rune(strings.ToLower(a)), []rune(strings.ToLower(b))
	i, j := 0, 0
	for i < len(ar) && j < len(br) {
		if unicode.IsDigit(ar[i]) && unicode.IsDigit(br[j]) {
			si, sj := i, j
			for i < len(ar) && unicode.IsDigit(ar[i]) {
				i++
			}
			for j < len(br) && unicode.IsDigit(br[j]) {
				j++
			}
			na, _ := strconv.ParseUint(string(ar[si:i]), 10, 64)
			nb, _ := strconv.ParseUint(string(br[sj:j]), 10, 64)
			if na != nb {
				return na < nb
			}
			continue
		}
		if ar[i] != br[j] {
			return ar[i] < br[j]
		}
		i++
		j++
	}
	if len(ar)-i != len(br)-j {
		return len(ar)-i < len(br)-j
	}
	return a < b
}

func (s *FileStore) write(ns, rel string, body io.Reader) (map[string]any, error) {
	abs, clean, err := s.resolve(ns, rel)
	if err != nil {
		return nil, err
	}
	if clean == "" {
		return nil, ferr(400, "a file name is required")
	}
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		return nil, err
	}
	if st, err := os.Stat(abs); err == nil && st.IsDir() {
		return nil, ferr(409, "a directory has that name")
	}
	var rnd [4]byte
	rand.Read(rnd[:])
	tmp := filepath.Join(filepath.Dir(abs), fmt.Sprintf(".upload-%d-%s-%s", os.Getpid(), strconv.FormatInt(time.Now().UnixMilli(), 36), hex.EncodeToString(rnd[:])))
	f, err := os.Create(tmp)
	if err != nil {
		return nil, err
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, h), io.LimitReader(body, s.maxBytes+1))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil && n > s.maxBytes {
		err = ferr(413, fmt.Sprintf("file larger than %d bytes", s.maxBytes))
	}
	if err == nil {
		err = os.Rename(tmp, abs)
	}
	if err != nil {
		os.Remove(tmp)
		return nil, err
	}
	s.announce(ns, map[string]any{"op": "put", "path": clean, "size": n})
	return map[string]any{"path": clean, "size": n, "sha256": hex.EncodeToString(h.Sum(nil)), "url": fileURL(ns, clean)}, nil
}

func (s *FileStore) remove(ns, rel string) (map[string]any, error) {
	abs, clean, err := s.resolve(ns, rel)
	if err != nil {
		return nil, err
	}
	if clean == "" {
		return nil, ferr(400, "refusing to delete the whole namespace")
	}
	if _, err := os.Stat(abs); err != nil {
		return nil, ferr(404, "not found")
	}
	if err := os.RemoveAll(abs); err != nil {
		return nil, err
	}
	s.announce(ns, map[string]any{"op": "delete", "path": clean})
	return map[string]any{"path": clean, "deleted": true}, nil
}

// renameBad: what a new name may not contain. A name is one plain path segment: no separator, no NUL, no control
// characters; "." and ".." and hidden names (a leading dot) are refused separately.
var renameBad = regexp.MustCompile(`[/\\\x00-\x1f\x7f]`)

// rename gives a file or folder a new name in the folder it is in. The new name is one plain path segment, so a
// rename never moves anything to another folder, let alone out of the namespace, and it never replaces an existing
// file or folder (409); only a change of letter case of the same entry is allowed onto "itself".
func (s *FileStore) rename(ns, rel, name string) (map[string]any, error) {
	abs, clean, err := s.resolve(ns, rel)
	if err != nil {
		return nil, err
	}
	if clean == "" {
		return nil, ferr(400, "refusing to rename the namespace")
	}
	name = strings.TrimSpace(name)
	if name == "" || name == "." || name == ".." || strings.HasPrefix(name, ".") || renameBad.MatchString(name) || len(name) > 255 {
		return nil, ferr(400, "invalid name")
	}
	src, err := os.Lstat(abs)
	if err != nil {
		return nil, ferr(404, "not found")
	}
	dir := ""
	if i := strings.LastIndexByte(clean, '/'); i >= 0 {
		dir = clean[:i+1]
	}
	to := dir + name
	dst := filepath.Join(filepath.Dir(abs), name)
	if to == clean {
		return map[string]any{"path": clean, "from": clean, "url": fileURL(ns, clean)}, nil
	}
	if st, err := os.Lstat(dst); err == nil && !(strings.EqualFold(to, clean) && os.SameFile(src, st)) {
		return nil, ferr(409, "a file or folder has that name")
	}
	if err := os.Rename(abs, dst); err != nil {
		return nil, err
	}
	s.announce(ns, map[string]any{"op": "rename", "path": to, "from": clean})
	return map[string]any{"path": to, "from": clean, "url": fileURL(ns, to)}, nil
}

func (s *FileStore) announce(ns string, v map[string]any) {
	publishEvent(s.nc, ns, "file", Event{Data: v})
}

// Stored files are user content: never let an uploaded HTML/SVG run scripts on the hub's origin.
const filesCSP = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox"

func (s *FileStore) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	setCORS(w.Header())
	w.Header().Set("access-control-expose-headers", "etag, content-range, content-length")
	send := func(status int, body any) {
		w.Header().Set("content-type", "application/json; charset=utf-8")
		w.Header().Set("cache-control", "no-store")
		w.WriteHeader(status)
		json.NewEncoder(w).Encode(body)
	}
	fail := func(err error) {
		var fe *fileError
		if errors.As(err, &fe) {
			send(fe.status, map[string]any{"error": fe.msg})
			return
		}
		send(500, map[string]any{"error": "internal error"})
	}
	parts := strings.Split(r.URL.EscapedPath(), "/") // "", "files", ns, rest…
	ns := ""
	if len(parts) > 2 {
		ns = parts[2]
	}
	var rest []string
	if len(parts) > 3 {
		rest = parts[3:]
	}
	decoded := make([]string, len(rest))
	for i, seg := range rest {
		d, err := url.PathUnescape(seg)
		if err != nil {
			fail(ferr(400, "bad URL encoding"))
			return
		}
		decoded[i] = d
	}
	rel := strings.Join(decoded, "/")
	wantsDir := strings.HasSuffix(r.URL.Path, "/") || len(rest) == 0
	switch r.Method {
	case http.MethodPut:
		if r.ContentLength > s.maxBytes {
			fail(ferr(413, fmt.Sprintf("file larger than %d bytes", s.maxBytes)))
			return
		}
		meta, err := s.write(ns, rel, r.Body)
		if err != nil {
			fail(err)
			return
		}
		send(201, meta)
		return
	case http.MethodDelete:
		if err := s.checkChange(r, ns, rel); err != nil {
			fail(err)
			return
		}
		meta, err := s.remove(ns, rel)
		if err != nil {
			fail(err)
			return
		}
		send(200, meta)
		return
	case http.MethodPatch:
		var body struct {
			Name string `json:"name"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
			fail(ferr(400, `expected {"name": "<new name>"}`))
			return
		}
		if err := s.checkChange(r, ns, rel); err != nil {
			fail(err)
			return
		}
		meta, err := s.rename(ns, rel, body.Name)
		if err != nil {
			fail(err)
			return
		}
		send(200, meta)
		return
	case http.MethodGet, http.MethodHead:
	default:
		w.Header().Set("allow", "GET, HEAD, PUT, DELETE, PATCH")
		send(405, map[string]any{"error": "method not allowed"})
		return
	}
	abs, clean, err := s.resolve(ns, rel)
	if err != nil {
		fail(err)
		return
	}
	st, statErr := os.Stat(abs)
	if wantsDir || (statErr == nil && st.IsDir()) {
		if statErr == nil && !st.IsDir() {
			fail(ferr(400, "not a directory"))
			return
		}
		entries, err := s.list(ns, clean)
		if err != nil {
			fail(err)
			return
		}
		send(200, map[string]any{"namespace": ns, "path": clean, "entries": entries})
		return
	}
	if statErr != nil {
		fail(ferr(404, "not found"))
		return
	}
	f, err := os.Open(abs)
	if err != nil {
		fail(ferr(404, "not found"))
		return
	}
	defer f.Close()
	h := w.Header()
	h.Set("content-type", mimeOf(abs))
	h.Set("cache-control", "no-cache")
	h.Set("x-content-type-options", "nosniff")
	h.Set("accept-ranges", "bytes")
	h.Set("etag", etagOf(st))
	h.Set("content-security-policy", filesCSP)
	http.ServeContent(w, r, "", st.ModTime(), f) // Range, If-None-Match, HEAD
}

func etagOf(st os.FileInfo) string {
	return fmt.Sprintf(`W/"%x-%x"`, st.Size(), st.ModTime().UnixMilli())
}
