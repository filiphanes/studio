// Package studioext is the Go SDK for Studio Hub extension backends: a thin layer over nats.go.
//
// A backend is any executable the hub starts (manifest "backend": { "command": "bin/my-driver" }). It is a plain
// NATS client of the hub's embedded server; this package reads the environment the hub provides, connects,
// and gives the same shape as the Node ctx:
//
//	func main() {
//		studioext.Run(func(ext *studioext.Ext) (func(), error) {
//			ext.Serve("myext.ping", func(data json.RawMessage, subject string) (any, error) { return "pong", nil }) // NATS service endpoint
//			ext.Subscribe("myext.cmd.*", func(data json.RawMessage, subject, reply string) { … })
//			ext.Publish("myext.state", map[string]any{"on": true})
//			ext.Subscribe("actions.myext.bump", func(data json.RawMessage, subject, reply string) { … }) // execute it
//			ext.RegisterAction(map[string]any{"id": "bump", "keys": []string{}})
//			ext.RegisterCue(map[string]any{"id": "load", "title": "Load", "address": "myext.cmd.load"})
//			var n int
//			ext.Get("myext.count", &n)
//			ext.Put("myext.count", n+1)
//			return func() { /* cleanup */ }, nil
//		})
//	}
//
// Bus payloads are native values (strings as text, numbers and booleans as their literal form, no value as an
// empty payload); records (structs, maps, slices) are JSON, and a string that JSON would read back as another
// type is quoted so it stays a string. KV values are always JSON. Run publishes ext.<id>.ready after setup and
// returns after ext.<id>.shutdown, SIGTERM, or when stdin closes (the hub went away). Actions registered with
// RegisterAction are removed from KV on shutdown.
package studioext

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"
	"github.com/nats-io/nats.go/micro"
)

// Info is STUDIO_EXTENSION.
type Info struct {
	ID          string                    `json:"id"`
	Name        string                    `json:"name"`
	Version     string                    `json:"version"`
	Dir         string                    `json:"dir"`
	BackendPath string                    `json:"backendPath"`
	Config      json.RawMessage           `json:"config"`
	I18n        map[string]map[string]any `json:"i18n"`
	Locales     []string                  `json:"locales"`
}

type Ext struct {
	Info
	NC       *nats.Conn          // the raw connection, for anything the helpers do not cover
	KV       jetstream.KeyValue  // the hub's KV bucket
	JS       jetstream.JetStream //
	FilesDir string              // this extension's file storage (served at /files/<id>/…)
	HTTPURL  string              // the hub's HTTP base URL
	Log      *log.Logger         // stdout → hub log

	svc micro.Service // its NATS service (Services Framework), created by the first Serve

	actionMu sync.Mutex
	actions  map[string]struct{} // action ids registered with RegisterAction
	cueMu    sync.Mutex
	cues     map[string]struct{} // cue ids registered with RegisterCue
}

// Error is a service error with a code (sent as the standard Nats-Service-Error headers).
type Error struct {
	Code    int
	Message string
}

func (e *Error) Error() string { return e.Message }

// Connect reads the environment the hub provides and connects.
func Connect() (*Ext, error) {
	var info Info
	if err := json.Unmarshal([]byte(os.Getenv("STUDIO_EXTENSION")), &info); err != nil || info.ID == "" {
		return nil, errors.New("STUDIO_EXTENSION is missing: this program is started by the hub")
	}
	nc, err := nats.Connect(os.Getenv("STUDIO_NATS_URL"), nats.Name("ext:"+info.ID), nats.MaxReconnects(-1))
	if err != nil {
		return nil, err
	}
	js, err := jetstream.New(nc)
	if err != nil {
		return nil, err
	}
	bucket := os.Getenv("STUDIO_KV_BUCKET")
	if bucket == "" {
		bucket = "studio"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	kv, err := js.KeyValue(ctx, bucket)
	if err != nil {
		return nil, fmt.Errorf("KV bucket %q: %w", bucket, err)
	}
	files := os.Getenv("STUDIO_FILES_DIR")
	return &Ext{Info: info, NC: nc, KV: kv, JS: js, FilesDir: files + string(os.PathSeparator) + info.ID,
		HTTPURL: os.Getenv("STUDIO_HTTP_URL"), Log: log.New(os.Stdout, "", 0)}, nil
}

// encodePayload turns a value into a native bus payload: nil is empty, strings are text unless JSON would read
// them as another type, []byte is passed through, and everything else is JSON. The JS and Python SDKs use the
// same rule (public/payload.js, sdk/python/studio_hub.py).
func encodePayload(v any) ([]byte, error) {
	switch x := v.(type) {
	case nil:
		return nil, nil
	case string:
		if x == "" || json.Valid([]byte(x)) {
			return json.Marshal(x) // JSON-looking text stays a string
		}
		return []byte(x), nil
	case []byte:
		return x, nil
	default:
		return json.Marshal(v)
	}
}

// Publish sends a native payload (see encodePayload): text, numbers, booleans or a JSON record.
func (e *Ext) Publish(subject string, v any) error {
	b, err := encodePayload(v)
	if err != nil {
		return err
	}
	return e.NC.Publish(subject, b)
}

// Subscribe calls fn for every message on a subject pattern.
func (e *Ext) Subscribe(subject string, fn func(data json.RawMessage, subject, reply string)) (*nats.Subscription, error) {
	return e.NC.Subscribe(subject, func(m *nats.Msg) {
		if len(m.Data) == 0 && m.Header.Get("Status") != "" {
			return
		}
		fn(m.Data, m.Subject, m.Reply)
	})
}

var (
	nonName    = regexp.MustCompile(`[^\w-]+`)
	semverRe   = regexp.MustCompile(`^\d+\.\d+\.\d+`)
	actionIDRe = regexp.MustCompile(`(?i)^[a-z0-9][a-z0-9_-]{0,63}$`)
)

// Serve answers requests on subject as an endpoint of the extension's NATS service (named after the extension;
// see `nats micro ls`). A returned error is sent as a standard service error (code 500, or an *Error's code).
func (e *Ext) Serve(subject string, fn func(data json.RawMessage, subject string) (any, error)) error {
	if e.svc == nil {
		version := e.Version
		if !semverRe.MatchString(version) {
			version = "0.0.0"
		}
		svc, err := micro.AddService(e.NC, micro.Config{Name: e.ID, Version: version, Description: e.Name, QueueGroupDisabled: true})
		if err != nil {
			return err
		}
		e.svc = svc
	}
	return e.svc.AddEndpoint(nonName.ReplaceAllString(subject, "_"), micro.HandlerFunc(func(req micro.Request) {
		out, err := fn(req.Data(), req.Subject())
		if err != nil {
			code := "500"
			var se *Error
			if errors.As(err, &se) {
				code = strconv.Itoa(se.Code)
			}
			req.Error(code, err.Error(), nil)
			return
		}
		b, err := encodePayload(out)
		if err != nil {
			req.Error("500", err.Error(), nil)
			return
		}
		req.Respond(b)
	}), micro.WithEndpointSubject(subject))
}

// Request sends v (native, like Publish) and decodes the reply into out (when non-nil). A *string gets the raw
// reply text; every other target is JSON.
func (e *Ext) Request(subject string, v, out any, timeout time.Duration) error {
	b, err := encodePayload(v)
	if err != nil {
		return err
	}
	m, err := e.NC.Request(subject, b, timeout)
	if err != nil {
		return err
	}
	if failure := m.Header.Get(micro.ErrorHeader); failure != "" {
		code, _ := strconv.Atoi(m.Header.Get(micro.ErrorCodeHeader))
		return &Error{Code: code, Message: failure}
	}
	if out == nil {
		return nil
	}
	if s, ok := out.(*string); ok {
		if json.Unmarshal(m.Data, s) != nil {
			*s = string(m.Data)
		}
		return nil
	}
	return json.Unmarshal(m.Data, out)
}

// Get decodes a KV value into out; found is false when the key does not exist.
func (e *Ext) Get(key string, out any) (found bool, err error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	entry, err := e.KV.Get(ctx, key)
	if errors.Is(err, jetstream.ErrKeyNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, json.Unmarshal(entry.Value(), out)
}

// Put stores v as JSON and returns the new revision.
func (e *Ext) Put(key string, v any) (uint64, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return 0, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return e.KV.Put(ctx, key, b)
}

// RegisterAction registers an operator action under KV actions.<id>.<action>, where every shell watches it. The
// record holds only { keys?, scope? }; the title and description are locale keys actions.<id>.<action>[.description]
// in the extension's locales/<lang>.json. The backend executes the action by subscribing to
// actions.<id>.<action> (the same string as the KV key). The hub clears actions.<id>.* when the extension is
// disabled, removed or restarted, so a backend registers its actions again in setup. Run removes them on shutdown.
func (e *Ext) RegisterAction(action map[string]any) error {
	id, _ := action["id"].(string)
	if !actionIDRe.MatchString(id) {
		return fmt.Errorf("action id %q must match %s", id, actionIDRe)
	}
	record := map[string]any{}
	switch keys := action["keys"].(type) {
	case []string:
		if len(keys) > 0 {
			record["keys"] = keys
		}
	case []any:
		if len(keys) > 0 {
			record["keys"] = keys
		}
	}
	if scope, _ := action["scope"].(string); scope == "panel" {
		record["scope"] = "panel"
	}
	if _, err := e.Put("actions."+e.ID+"."+id, record); err != nil {
		return err
	}
	e.actionMu.Lock()
	if e.actions == nil {
		e.actions = map[string]struct{}{}
	}
	e.actions[id] = struct{}{}
	e.actionMu.Unlock()
	return nil
}

// UnregisterAction removes one action from KV.
func (e *Ext) UnregisterAction(id string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err := e.KV.Delete(ctx, "actions."+e.ID+"."+id)
	e.actionMu.Lock()
	delete(e.actions, id)
	e.actionMu.Unlock()
	if errors.Is(err, jetstream.ErrKeyNotFound) {
		return nil
	}
	return err
}

func (e *Ext) unregisterActions() {
	e.actionMu.Lock()
	ids := make([]string, 0, len(e.actions))
	for id := range e.actions {
		ids = append(ids, id)
	}
	e.actionMu.Unlock()
	for _, id := range ids {
		if err := e.UnregisterAction(id); err != nil {
			e.Log.Printf("unregistering action %q failed: %v", id, err)
		}
	}
}

// RegisterCue registers a cue item under KV cues.<id>.<cue> for the Rundown Cue panel's Add menu. The record
// carries title/i18n/icon/address/match/value/order; the key is the identity. The hub clears cues.<id>.* when
// the extension is disabled, removed or restarted, so a backend registers again in setup. Run removes them on
// shutdown.
func (e *Ext) RegisterCue(cue map[string]any) error {
	id, _ := cue["id"].(string)
	if !actionIDRe.MatchString(id) {
		return fmt.Errorf("cue id %q must match %s", id, actionIDRe)
	}
	address, _ := cue["address"].(string)
	address = strings.TrimSpace(address)
	if address == "" {
		return fmt.Errorf("cue %q: address is required", id)
	}
	record := map[string]any{"address": address}
	for _, key := range []string{"title", "icon", "match"} {
		if v, ok := cue[key].(string); ok && v != "" {
			record[key] = v
		}
	}
	if i18n, ok := cue["i18n"]; ok && i18n != nil {
		record["i18n"] = i18n
	}
	if v, ok := cue["value"]; ok {
		record["value"] = v
	}
	switch order := cue["order"].(type) {
	case int, int64, float64:
		record["order"] = order
	}
	if _, err := e.Put("cues."+e.ID+"."+id, record); err != nil {
		return err
	}
	e.cueMu.Lock()
	if e.cues == nil {
		e.cues = map[string]struct{}{}
	}
	e.cues[id] = struct{}{}
	e.cueMu.Unlock()
	return nil
}

// UnregisterCue removes one cue item from KV.
func (e *Ext) UnregisterCue(id string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err := e.KV.Delete(ctx, "cues."+e.ID+"."+id)
	e.cueMu.Lock()
	delete(e.cues, id)
	e.cueMu.Unlock()
	if errors.Is(err, jetstream.ErrKeyNotFound) {
		return nil
	}
	return err
}

func (e *Ext) unregisterCues() {
	e.cueMu.Lock()
	ids := make([]string, 0, len(e.cues))
	for id := range e.cues {
		ids = append(ids, id)
	}
	e.cueMu.Unlock()
	for _, id := range ids {
		if err := e.UnregisterCue(id); err != nil {
			e.Log.Printf("unregistering cue %q failed: %v", id, err)
		}
	}
}

// Run connects, calls setup, publishes ready and blocks until the hub asks the backend to stop; then it calls
// the cleanup function setup returned (if any) and drains the connection.
func Run(setup func(ext *Ext) (cleanup func(), err error)) {
	ext, err := Connect()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	stop := make(chan struct{}, 1)
	signalStop := func() {
		select {
		case stop <- struct{}{}:
		default:
		}
	}
	go func() { io.Copy(io.Discard, os.Stdin); signalStop() }() // EOF: the hub closed stdin or went away
	sigs := make(chan os.Signal, 1)
	signal.Notify(sigs, syscall.SIGTERM)
	signal.Ignore(syscall.SIGINT) // the hub coordinates shutdown
	go func() { <-sigs; signalStop() }()
	ext.NC.Subscribe("ext."+ext.ID+".shutdown", func(*nats.Msg) { signalStop() })

	cleanup, err := setup(ext)
	if err != nil {
		fmt.Fprintln(os.Stderr, "activation failed:", err)
		os.Exit(1)
	}
	ext.NC.Flush()
	ext.Publish("ext."+ext.ID+".ready", map[string]int{"pid": os.Getpid()})
	<-stop
	if cleanup != nil {
		cleanup()
	}
	ext.unregisterActions()
	ext.unregisterCues()
	if ext.svc != nil {
		ext.svc.Stop()
	}
	ext.NC.FlushTimeout(time.Second) // what cleanup published goes out before the process ends
	ext.NC.Close()
}
