package hub

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/micro"
)

// HTTP: routing, generic static files, /api/info and the bridge to extension HTTP mounts. What pages need
// beyond plain files (the import map, generated MF manifests) is ui.go's business.

var mimeTypes = map[string]string{
	".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".mjs": "application/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".map": "application/json; charset=utf-8",
	".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
	".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8",
	".md": "text/markdown; charset=utf-8", ".gif": "image/gif", ".avif": "image/avif", ".ttf": "font/ttf", ".otf": "font/otf",
	".csv": "text/csv; charset=utf-8", ".xml": "application/xml", ".pdf": "application/pdf", ".zip": "application/zip",
	".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".mp3": "audio/mpeg",
	".m4a": "audio/mp4", ".aac": "audio/aac", ".wav": "audio/wav", ".ogg": "audio/ogg", ".oga": "audio/ogg", ".flac": "audio/flac",
}

func mimeOf(file string) string {
	ext := strings.ToLower(filepath.Ext(file))
	if t, ok := mimeTypes[ext]; ok {
		return t
	}
	if t := mime.TypeByExtension(ext); t != "" {
		return t
	}
	return "application/octet-stream"
}

func setCORS(h http.Header) {
	h.Set("access-control-allow-origin", "*")
	h.Set("cross-origin-resource-policy", "cross-origin")
}

func sendJSON(w http.ResponseWriter, status int, body any) {
	setCORS(w.Header())
	w.Header().Set("content-type", "application/json; charset=utf-8")
	w.Header().Set("cache-control", "no-store")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(body)
}

func sendText(w http.ResponseWriter, status int, text string) {
	setCORS(w.Header())
	w.Header().Set("content-type", "text/plain; charset=utf-8")
	w.WriteHeader(status)
	io.WriteString(w, text)
}

func (h *Hub) handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if err := recover(); err != nil && err != http.ErrAbortHandler {
				h.log.Error("request %s failed: %v", r.URL.Path, err)
			}
		}()
		p := r.URL.Path
		switch {
		case r.Method == http.MethodOptions:
			setCORS(w.Header())
			w.Header().Set("access-control-allow-methods", "GET, HEAD, POST, PUT, DELETE, OPTIONS")
			w.Header().Set("access-control-allow-headers", "content-type, accept, range, if-none-match")
			w.Header().Set("access-control-max-age", "86400")
			w.WriteHeader(204)
		case p == "/nats":
			h.proxy.ServeHTTP(w, r) // fallback for browsers that can't reach the NATS WebSocket port
		case p == "/api/info":
			h.handleInfo(w, r)
		case strings.HasPrefix(p, "/api/"):
			sendJSON(w, 404, map[string]any{"error": fmt.Sprintf("no route %s %s (control and state are on NATS)", r.Method, p)})
		default:
			if target, ok := legacyExtensionPath(p); ok {
				if r.URL.RawQuery != "" {
					target += "?" + r.URL.RawQuery
				}
				http.Redirect(w, r, target, http.StatusMovedPermanently)
				return
			}
			if id, prefix, status, ok := h.ext.HTTPRoute(p); ok {
				h.handleExtHTTP(w, r, id, prefix, status)
				return
			}
			switch {
			case p == "/files" || strings.HasPrefix(p, "/files/"):
				h.files.ServeHTTP(w, r)
			case r.Method != http.MethodGet && r.Method != http.MethodHead:
				sendText(w, 405, "Method Not Allowed")
			case strings.HasPrefix(p, "/ext/"):
				h.ui.serveExtension(w, r, strings.TrimPrefix(p, "/ext/"))
			default:
				h.ui.servePublic(w, r, p)
			}
		}
	})
}

// natsWebSocketProxy hands /nats to nats-server's WebSocket listener. After the upgrade it only copies bytes
// both ways: browsers speak the NATS protocol to nats-server itself, on the hub's one HTTP port.
func natsWebSocketProxy(port int) http.Handler {
	target := &url.URL{Scheme: "http", Host: fmt.Sprintf("127.0.0.1:%d", port)}
	return &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(target)
			pr.Out.URL.Path, pr.Out.URL.RawPath = "/", ""
			pr.SetXForwarded()
		},
		FlushInterval: -1,
	}
}

// legacyExtensionPath keeps old OBS/vMix browser sources and bookmarks working: extension files were served at
// /extensions/ and some extension folders were renamed (scripture → bible, dmx-lighting → dmx).
func legacyExtensionPath(p string) (string, bool) {
	moved := false
	if rest, ok := strings.CutPrefix(p, "/extensions/"); ok {
		p, moved = "/ext/"+rest, true
	}
	for _, move := range [][2]string{
		{"/ext/scripture/", "/ext/bible/"},
		{"/ext/dmx-lighting/", "/ext/dmx/"},
	} {
		if strings.HasPrefix(p, move[0]) {
			return move[1] + strings.TrimPrefix(p, move[0]), true
		}
	}
	return p, moved
}

// ───────────────────────── static files ─────────────────────────

// resolveStatic maps base/rel to a file (index.html for folders). It refuses traversal, hidden segments, `deny`
// and node_modules unless allowNodeModules.
func resolveStatic(base, rel, deny string, allowNodeModules bool) (string, os.FileInfo, bool) {
	if strings.ContainsRune(rel, 0) {
		return "", nil, false
	}
	clean := strings.TrimPrefix(path.Clean("/"+rel), "/")
	for _, seg := range strings.Split(clean, "/") {
		if strings.HasPrefix(seg, ".") || (seg == "node_modules" && !allowNodeModules) {
			return "", nil, false
		}
	}
	if deny != "" && clean == deny {
		return "", nil, false
	}
	file := filepath.Join(base, filepath.FromSlash(clean))
	st, err := os.Stat(file)
	if err == nil && st.IsDir() {
		file = filepath.Join(file, "index.html")
		st, err = os.Stat(file)
	}
	if err != nil || st.IsDir() {
		return "", nil, false
	}
	return file, st, true
}

// serveContent sends a file's (or a page's) bytes with the hub's caching rules: revalidate, weak ETag, Range.
func serveContent(w http.ResponseWriter, r *http.Request, name, etag string, content io.ReadSeeker) {
	hd := w.Header()
	setCORS(hd)
	hd.Set("content-type", mimeOf(name))
	hd.Set("cache-control", "no-cache")
	hd.Set("x-content-type-options", "nosniff")
	hd.Set("etag", etag)
	http.ServeContent(w, r, "", time.Time{}, content)
}

func serveFile(w http.ResponseWriter, r *http.Request, file string, st os.FileInfo) {
	f, err := os.Open(file)
	if err != nil {
		sendText(w, 404, "Not Found")
		return
	}
	defer f.Close()
	serveContent(w, r, file, etagOf(st), f)
}

// ───────────────────────── /api/info ─────────────────────────

// handleInfo: what a browser needs before it can reach NATS (where NATS listens, the KV bucket, the clock) and
// the hub's identity. Control and state are on NATS: KV, and the service studio-hub.
func (h *Hub) handleInfo(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		sendJSON(w, 405, map[string]any{"error": "GET /api/info"})
		return
	}
	sendJSON(w, 200, h.info())
}

// ───────────────────────── extension HTTP mounts ─────────────────────────

// handleExtHTTP forwards a request under a declared prefix as a NATS request on ext.<id>.http (JSON; binary bodies travel as bodyBase64):
//
//	{ method, path, query, headers: { content-type, accept }, body }   (body: parsed JSON when the request says
//	                                                                    it is JSON, text for text, else bytes)
//
// and the backend answers { status?, headers?, body?, redirect? }. A byte body is sent as is, a string as text and
// anything else as JSON, unless the backend set content-type. A thrown handler error becomes a problem response
// with its code.
func (h *Hub) handleExtHTTP(w http.ResponseWriter, r *http.Request, id, prefix, status string) {
	problem := func(code int, detail string) {
		setCORS(w.Header())
		w.Header().Set("content-type", "application/problem+json; charset=utf-8")
		w.Header().Set("cache-control", "no-store")
		w.WriteHeader(code)
		json.NewEncoder(w).Encode(map[string]any{"title": http.StatusText(code), "status": code, "detail": detail, "instance": r.URL.Path})
	}
	if status != "running" {
		problem(503, fmt.Sprintf("extension %q is %s", id, status))
		return
	}
	var body any
	var bodyBase64 string
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		raw, err := io.ReadAll(io.LimitReader(r.Body, 4*1024*1024+1))
		if err != nil {
			problem(400, err.Error())
			return
		}
		if len(raw) > 4*1024*1024 {
			problem(413, "request body over 4 MB")
			return
		}
		mt, _, _ := mime.ParseMediaType(r.Header.Get("content-type"))
		switch {
		case len(raw) == 0:
		case mt == "application/json" || strings.HasSuffix(mt, "+json"):
			if json.Unmarshal(raw, &body) != nil {
				problem(400, "request body is not valid JSON")
				return
			}
		case mt == "" || strings.HasPrefix(mt, "text/") || mt == "application/x-www-form-urlencoded" || strings.HasSuffix(mt, "+xml") || mt == "application/xml":
			body = string(raw)
		default:
			body = nil
			bodyBase64 = base64.StdEncoding.EncodeToString(raw) // binary
		}
	}
	query := map[string]any{}
	for k, v := range r.URL.Query() {
		query[k] = v[len(v)-1]
	}
	header := func(k string) any {
		if v := r.Header.Get(k); v != "" {
			return v
		}
		return nil
	}
	sub := strings.TrimPrefix(r.URL.Path, prefix)
	if sub == "" {
		sub = "/"
	}
	fwd := map[string]any{
		"method": r.Method, "path": sub, "query": query,
		"headers": map[string]any{"content-type": header("content-type"), "accept": header("accept")},
		"body":    body,
	}
	if bodyBase64 != "" {
		fwd["bodyBase64"] = bodyBase64
	}
	req, err := json.Marshal(fwd)
	if err != nil {
		problem(400, err.Error())
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	msg, err := h.nc.RequestWithContext(ctx, "ext."+id+".http", req)
	if err != nil {
		switch {
		case errors.Is(err, context.DeadlineExceeded) || errors.Is(err, nats.ErrTimeout):
			problem(504, fmt.Sprintf("request %q timed out", "ext."+id+".http"))
		case errors.Is(err, nats.ErrNoResponders):
			problem(503, fmt.Sprintf("extension %q is not answering HTTP requests", id))
		default:
			problem(502, err.Error())
		}
		return
	}
	if failure := msg.Header.Get(micro.ErrorHeader); failure != "" { // the handler threw
		code, _ := strconv.Atoi(msg.Header.Get(micro.ErrorCodeHeader))
		if code < 400 || code > 599 {
			code = 500
		}
		problem(code, failure)
		return
	}
	out, ok := decodePayload(msg.Data, msg.Header.Get("Content-Type")).(map[string]any)
	if !ok && len(msg.Data) > 0 {
		problem(502, "the extension sent an invalid response")
		return
	}
	hd := w.Header()
	setCORS(hd)
	code := 200
	hasStatus := false
	switch n := out["status"].(type) {
	case int64:
		code, hasStatus = int(n), true
	case float64:
		code, hasStatus = int(n), true
	}
	if redirect, _ := out["redirect"].(string); redirect != "" {
		hd.Set("location", redirect)
		hd.Set("cache-control", "no-cache")
		if !hasStatus {
			code = 302
		}
		w.WriteHeader(code)
		return
	}
	hd.Set("cache-control", "no-store")
	if headers, ok := out["headers"].(map[string]any); ok {
		for k, v := range headers {
			if s, ok := v.(string); ok {
				hd.Set(k, s)
			}
		}
	}
	var payload []byte
	defaultType := "application/json; charset=utf-8"
	switch b := out["body"].(type) {
	case nil:
		if b64, _ := out["bodyBase64"].(string); b64 != "" {
			raw, err := base64.StdEncoding.DecodeString(b64)
			if err != nil {
				problem(502, "the extension sent invalid base64")
				return
			}
			payload, defaultType = raw, "application/octet-stream"
		}
	case []byte:
		payload, defaultType = b, "application/octet-stream"
	case string:
		payload, defaultType = []byte(b), "text/plain; charset=utf-8"
	default:
		payload, err = json.Marshal(b)
		if err != nil {
			problem(502, "the extension sent a body that is not JSON-compatible")
			return
		}
	}
	if hd.Get("content-type") == "" && payload != nil {
		hd.Set("content-type", defaultType)
	}
	w.WriteHeader(code)
	if r.Method != http.MethodHead && len(payload) > 0 {
		w.Write(payload)
	}
}
