package hub

import (
	"encoding/json"
	"regexp"
	"strings"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/micro"
)

// The NATS service "studio-hub" (Services Framework: `nats micro info studio-hub`): a thin adapter from requests to
// the manager's operations. Replies { ok: true }; failures are standard service errors (400 bad payload, 500).
//
//	hub.ext.reload  extension id, or no payload to rescan     hub.ext.restart / .kill  extension id
//	hub.ext.toggle  { id, enabled }
//
// The id is a native payload (`nats req hub.ext.restart lyrics`); a JSON string (`'"lyrics"'`) still works.

var semverRe = regexp.MustCompile(`^\d+\.\d+\.\d+`)

// idFrom accepts both a native text payload and a JSON string (and null/empty, which means "all").
func idFrom(data []byte) string {
	var id string
	if json.Unmarshal(data, &id) == nil {
		return id
	}
	return strings.TrimSpace(string(data))
}

func addControlService(nc *nats.Conn, version string, m *Manager) error {
	if !semverRe.MatchString(version) {
		version = "0.0.0"
	}
	svc, err := micro.AddService(nc, micro.Config{
		Name:               "studio-hub",
		Version:            version,
		Description:        "Studio Hub: extension control",
		QueueGroupDisabled: true, // each hub (leafnodes) controls only its own extensions
	})
	if err != nil {
		return err
	}
	byID := func(fn func(string) error) micro.HandlerFunc {
		return func(req micro.Request) {
			id := idFrom(req.Data())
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
			respond(req, m.Reload(idFrom(req.Data()))) // null or no payload: rescan everything
		}),
		"toggle": micro.HandlerFunc(func(req micro.Request) {
			var body struct {
				ID      string `json:"id"`
				Enabled *bool  `json:"enabled"`
			}
			if json.Unmarshal(req.Data(), &body) != nil || body.ID == "" {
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
	return nil
}

func respond(req micro.Request, err error) {
	if err != nil {
		req.Error("500", err.Error(), nil)
		return
	}
	req.Respond([]byte(`{"ok":true}`))
}
