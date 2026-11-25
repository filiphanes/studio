package hub

import (
	"encoding/json"
	"regexp"
	"strings"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/micro"
)

// The NATS service "studio-hub" (Services Framework: `nats micro info studio-hub`): a thin adapter from requests to
// the manager's operations, plus the hub clock. Replies are CBOR (core/wire): { ok: true }; failures are standard
// service errors (400 bad payload, 500).
//
//	hub.ext.reload  extension id, or no payload to rescan     hub.ext.restart / .kill  extension id
//	hub.ext.toggle  { id, enabled }
//	hub.time        → the hub's wall clock in ms (a float with µs precision): clients sample it NTP-style
//	                  (lowest round trip wins) so every station and backend shares one clock
//
// Payloads are JSON (payload.go); a bare id from the CLI (`nats req hub.ext.restart lyrics`) is read as text.

var semverRe = regexp.MustCompile(`^\d+\.\d+\.\d+`)

// idFrom reads an extension id payload (empty means "all").
func idFrom(req micro.Request) string {
	return strings.TrimSpace(payloadText(req.Data(), req.Headers().Get("Content-Type")))
}

func addControlService(nc *nats.Conn, version string, m *Manager) error {
	if !semverRe.MatchString(version) {
		version = "0.0.0"
	}
	svc, err := micro.AddService(nc, micro.Config{
		Name:               "studio-hub",
		Version:            version,
		Description:        "Studio Hub: extension control and the hub clock",
		QueueGroupDisabled: true, // control: every hub that serves it executes it
	})
	if err != nil {
		return err
	}
	byID := func(fn func(string) error) micro.HandlerFunc {
		return func(req micro.Request) {
			id := idFrom(req)
			if id == "" {
				req.Error("400", "the payload is the extension id", nil)
				return
			}
			respond(req, fn(id))
		}
	}
	endpoints := map[string]micro.Handler{
		"restart": byID(m.Restart),
		"kill":    byID(m.Kill),
		"reload": micro.HandlerFunc(func(req micro.Request) {
			respond(req, m.Reload(idFrom(req))) // no payload: rescan everything
		}),
		"toggle": micro.HandlerFunc(func(req micro.Request) {
			var body struct {
				ID      string `json:"id"`
				Enabled *bool  `json:"enabled"`
			}
			if json.Unmarshal(payloadJSON(req.Data(), req.Headers().Get("Content-Type")), &body) != nil || body.ID == "" {
				req.Error("400", `the payload is { "id", "enabled" }`, nil)
				return
			}
			respond(req, m.Toggle(body.ID, body.Enabled == nil || *body.Enabled))
		}),
	}
	for name, h := range endpoints {
		if err := svc.AddEndpoint(name, h, micro.WithEndpointSubject("hub.ext."+name)); err != nil {
			return err
		}
	}
	// The clock: a queue group, so a client gets one answer (its own hub's when hubs are linked by leafnodes:
	// NATS prefers local queue members).
	return svc.AddEndpoint("time", micro.HandlerFunc(func(req micro.Request) {
		req.Respond(mustJSON(float64(time.Now().UnixMicro()) / 1000))
	}), micro.WithEndpointSubject("hub.time"), micro.WithEndpointQueueGroup("hub"))
}

var okReply = []byte(`{"ok":true}`)

func respond(req micro.Request, err error) {
	if err != nil {
		req.Error("500", err.Error(), nil)
		return
	}
	req.Respond(okReply)
}
