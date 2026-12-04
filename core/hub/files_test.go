package hub

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/nats-io/nats.go"
)

// A rename changes one name in place: it never moves anything to another folder or out of the namespace, never
// replaces what is there, and is announced like a write.
func TestFileRenameStaysInPlace(t *testing.T) {
	_, nc := startTestKV(t)
	root := t.TempDir()
	s := &FileStore{root: root, maxBytes: 1 << 20, nc: nc, isNamespace: func(ns string) bool { return ns == "ograf" || ns == "other" }}
	srv := httptest.NewServer(s)
	defer srv.Close()

	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	write := func(rel, body string) {
		t.Helper()
		p := filepath.Join(root, filepath.FromSlash(rel))
		must(os.MkdirAll(filepath.Dir(p), 0o755))
		must(os.WriteFile(p, []byte(body), 0o644))
	}
	exists := func(rel string) bool {
		_, err := os.Lstat(filepath.Join(root, filepath.FromSlash(rel)))
		return err == nil
	}
	patch := func(path, body string) (int, map[string]any) {
		t.Helper()
		req, _ := http.NewRequest(http.MethodPatch, srv.URL+path, strings.NewReader(body))
		res, err := http.DefaultClient.Do(req)
		must(err)
		defer res.Body.Close()
		var out map[string]any
		json.NewDecoder(res.Body).Decode(&out)
		return res.StatusCode, out
	}
	write("ograf/media/show/a.jpg", "a")
	write("ograf/media/show/b.jpg", "b")
	write("ograf/graphics/g.mjs", "g")
	write("other/secret.txt", "s")

	events := make(chan string, 4)
	sub, err := nc.Subscribe("event.ograf.file", func(m *nats.Msg) { events <- string(m.Data) })
	must(err)
	defer sub.Unsubscribe()
	must(nc.Flush())

	// A plain new name: the file stays in its folder.
	code, out := patch("/files/ograf/media/show/a.jpg", `{"name":"Sunrise 1.jpg"}`)
	if code != 200 || out["path"] != "media/show/Sunrise 1.jpg" || out["from"] != "media/show/a.jpg" || out["url"] != "/files/ograf/media/show/Sunrise%201.jpg" {
		t.Fatalf("rename: %d %v", code, out)
	}
	if exists("ograf/media/show/a.jpg") || !exists("ograf/media/show/Sunrise 1.jpg") {
		t.Fatal("the file was not renamed in place")
	}
	select {
	case e := <-events:
		if !strings.Contains(e, `"op":"rename"`) || !strings.Contains(e, `"from":"media/show/a.jpg"`) {
			t.Fatalf("event: %s", e)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no file event for the rename")
	}

	// Anything that would leave the folder, hide the file or replace another is refused, and nothing changes.
	refused := map[string]int{
		`{"name":"../g.jpg"}`:             400,
		`{"name":"../../graphics/x.mjs"}`: 400,
		`{"name":"sub/x.jpg"}`:            400,
		`{"name":"x\\y.jpg"}`:             400,
		`{"name":".."}`:                   400,
		`{"name":".hidden"}`:              400,
		`{"name":""}`:                     400,
		`{"name":"a\u0000.jpg"}`:          400,
		`{"name":"b.jpg"}`:                409,
		`not json`:                        400,
	}
	for body, want := range refused {
		if code, out := patch("/files/ograf/media/show/Sunrise%201.jpg", body); code != want {
			t.Errorf("%s: got %d %v, want %d", body, code, out, want)
		}
	}
	// The source itself must be a path inside the namespace.
	for path, want := range map[string]int{
		"/files/ograf/":                      400, // the namespace itself
		"/files/ograf/..%2Fother/secret.txt": 400,
		"/files/ograf/media/missing.jpg":     404,
		"/files/nope/media/show/b.jpg":       404,
	} {
		if code, out := patch(path, `{"name":"z.jpg"}`); code != want {
			t.Errorf("%s: got %d %v, want %d", path, code, out, want)
		}
	}
	if !exists("ograf/media/show/Sunrise 1.jpg") || !exists("ograf/media/show/b.jpg") || !exists("ograf/graphics/g.mjs") || !exists("other/secret.txt") {
		t.Fatal("a refused rename changed something")
	}

	// A folder renames the same way; a change of letter case is allowed onto the same entry.
	if code, out := patch("/files/ograf/media/show", `{"name":"Show"}`); code != 200 || out["path"] != "media/Show" {
		t.Fatalf("folder rename: %d %v", code, out)
	}
	if !exists("ograf/media/Show/b.jpg") {
		t.Fatal("the folder's files did not move with it")
	}
}

// A namespace that declares managed folders can be renamed and deleted in only inside them by other clients; its
// own backend (the files token) may change any of its files; a namespace without the declaration stays open.
func TestFileChangesStayInManagedFolders(t *testing.T) {
	_, nc := startTestKV(t)
	root := t.TempDir()
	s := &FileStore{root: root, maxBytes: 1 << 20, nc: nc,
		isNamespace: func(ns string) bool { return ns == "ograf" || ns == "other" },
		managed: func(ns string) ([]string, bool) {
			if ns == "ograf" {
				return []string{"media/"}, true
			}
			return nil, false
		},
		ownerToken: func(ns string) string { return "token-" + ns },
	}
	srv := httptest.NewServer(s)
	defer srv.Close()
	for _, rel := range []string{"ograf/media/a.jpg", "ograf/media/b.jpg", "ograf/graphics/g.mjs", "ograf/graphics/h.mjs", "ograf/top.txt", "other/x.txt"} {
		p := filepath.Join(root, filepath.FromSlash(rel))
		os.MkdirAll(filepath.Dir(p), 0o755)
		os.WriteFile(p, []byte("x"), 0o644)
	}
	do := func(method, path, body, token string) int {
		t.Helper()
		req, _ := http.NewRequest(method, srv.URL+path, strings.NewReader(body))
		if token != "" {
			req.Header.Set(FilesTokenHeader, token)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		return res.StatusCode
	}
	exists := func(rel string) bool {
		_, err := os.Lstat(filepath.Join(root, filepath.FromSlash(rel)))
		return err == nil
	}
	// Outside media/ (and the media folder itself): refused for a browser, a wrong token or another namespace's.
	for _, c := range []struct{ method, path, body, token string }{
		{"DELETE", "/files/ograf/graphics/g.mjs", "", ""},
		{"DELETE", "/files/ograf/graphics", "", ""},
		{"DELETE", "/files/ograf/media", "", ""},
		{"DELETE", "/files/ograf/top.txt", "", "token-other"},
		{"PATCH", "/files/ograf/graphics/g.mjs", `{"name":"z.mjs"}`, ""},
		{"PATCH", "/files/ograf/media", `{"name":"m2"}`, "wrong"},
	} {
		if code := do(c.method, c.path, c.body, c.token); code != 403 {
			t.Errorf("%s %s (token %q): %d, want 403", c.method, c.path, c.token, code)
		}
	}
	if !exists("ograf/graphics/g.mjs") || !exists("ograf/media") || !exists("ograf/top.txt") {
		t.Fatal("a refused change changed something")
	}
	// Inside media/: anyone. The namespace's own backend: anywhere in it. An undeclared namespace: anywhere.
	if code := do("PATCH", "/files/ograf/media/a.jpg", `{"name":"c.jpg"}`, ""); code != 200 || !exists("ograf/media/c.jpg") {
		t.Fatalf("rename in media: %d", code)
	}
	if code := do("DELETE", "/files/ograf/media/b.jpg", "", ""); code != 200 || exists("ograf/media/b.jpg") {
		t.Fatalf("delete in media: %d", code)
	}
	if code := do("DELETE", "/files/ograf/graphics/h.mjs", "", "token-ograf"); code != 200 || exists("ograf/graphics/h.mjs") {
		t.Fatalf("the backend's delete: %d", code)
	}
	if code := do("DELETE", "/files/other/x.txt", "", ""); code != 200 {
		t.Fatalf("an undeclared namespace: %d", code)
	}
}
