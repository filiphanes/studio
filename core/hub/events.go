package hub

import (
	"time"

	"github.com/nats-io/nats.go"
)

// Events: one shape for everything that happens (as opposed to state, which is KV). The subject is
// event.<origin>.<name>, the origin being the extension id (or a core origin: hub, shared), and the payload
//
//	{ level: "info"|"warn"|"error", message?, code?, address?, data?, time }
//
// where address names the KV parameter or instance the event concerns and time is the hub clock (ms). Shells
// toast warn/error events; panels subscribe to the names they care about. public/events.js and sdk/node use
// the same shape.
type Event struct {
	Level   string `json:"level"`
	Message string `json:"message,omitempty"`
	Code    string `json:"code,omitempty"`
	Address string `json:"address,omitempty"`
	Data    any    `json:"data,omitempty"`
	Time    int64  `json:"time"`
}

func publishEvent(nc *nats.Conn, origin, name string, ev Event) {
	if ev.Level == "" {
		ev.Level = "info"
	}
	ev.Time = time.Now().UnixMilli()
	nc.Publish("event."+origin+"."+name, mustJSON(ev))
}
