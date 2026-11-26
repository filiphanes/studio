package hub

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// UI delivery: what the shell and extension pages need on top of plain files.
//
//   - Every HTML page gets public/importmap.json (the shell, output pages, renderer pages), so @studio/*,
//     vanjs-core and the vendored NATS client resolve the same everywhere. Pages with their own map are left alone.
//   - The vendored packages in public/vendor/node_modules are served (node_modules is refused everywhere else).
//   - Layout URLs (/worship, /td-desk …) are client-side routes: they get the shell.
type uiDelivery struct {
	root string // the app folder (public/ lives here)
	ext  *Manager
}

var layoutRouteRe = regexp.MustCompile(`^/([\w-]+)/?$`)

func (u *uiDelivery) public() string { return filepath.Join(u.root, "public") }

func (u *uiDelivery) servePublic(w http.ResponseWriter, r *http.Request, p string) {
	if m := layoutRouteRe.FindStringSubmatch(p); m != nil && !exists(filepath.Join(u.public(), m[1])) {
		p = "/index.html"
	}
	vendored := strings.HasPrefix(p, "/vendor/node_modules/")
	u.serve(w, r, u.public(), p, "", vendored)
}

// serveExtension serves /ext/<id>/<rest>: the extension's files except its backend source.
func (u *uiDelivery) serveExtension(w http.ResponseWriter, r *http.Request, idAndRest string) {
	id, rest, _ := strings.Cut(idAndRest, "/")
	if rest == "manifest.json" {
		// The manifest as resolved by the hub (discovered panels, locales), not the bare file.
		body, ok := u.ext.ManifestJSON(id)
		if !ok {
			sendText(w, 404, fmt.Sprintf("unknown extension %q", id))
			return
		}
		serveContent(w, r, "manifest.json", fmt.Sprintf(`W/"%x"`, sha256.Sum256(body)), bytes.NewReader(body))
		return
	}
	dir, deny, ok := u.ext.StaticDir(id)
	if !ok {
		sendText(w, 404, fmt.Sprintf("unknown extension %q", id))
		return
	}
	u.serve(w, r, dir, rest, deny, false)
}

func (u *uiDelivery) serve(w http.ResponseWriter, r *http.Request, base, rel, deny string, allowNodeModules bool) {
	file, st, ok := resolveStatic(base, rel, deny, allowNodeModules)
	if !ok {
		sendText(w, 404, "Not Found")
		return
	}
	if strings.EqualFold(filepath.Ext(file), ".html") {
		if page, etag, ok := u.withImportMap(file, st); ok {
			serveContent(w, r, file, etag, bytes.NewReader(page))
			return
		}
	}
	serveFile(w, r, file, st)
}

var headTagRe = regexp.MustCompile(`(?i)<head[^>]*>`)

// withImportMap returns the page with the import map at the start of <head>. The map file is read on every
// request: edit it and reload.
func (u *uiDelivery) withImportMap(file string, st os.FileInfo) ([]byte, string, bool) {
	page, err := os.ReadFile(file)
	if err != nil || bytes.Contains(page, []byte(`type="importmap"`)) {
		return nil, "", false
	}
	mapFile := filepath.Join(u.public(), "importmap.json")
	importMap, err := os.ReadFile(mapFile)
	if err != nil {
		return nil, "", false
	}
	mst, _ := os.Stat(mapFile)
	tag := append(append([]byte("\n    <script type=\"importmap\">"), bytes.TrimSpace(importMap)...), "</script>"...)
	if loc := headTagRe.FindIndex(page); loc != nil {
		page = append(page[:loc[1]:loc[1]], append(tag, page[loc[1]:]...)...)
	} else {
		page = append(tag, page...)
	}
	return page, fmt.Sprintf(`W/"%x-%x-%x"`, st.Size(), st.ModTime().UnixMilli(), mst.ModTime().UnixMilli()), true
}
