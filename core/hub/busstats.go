package hub

import (
	"context"
	"time"
)

// Bus statistics are on demand (/api/info) and slow-consumer reports are logged; the hub publishes no periodic
// self-metrics. The studio bus carries show data, not a dashboard.

func (h *Hub) stats() map[string]any {
	out := map[string]any{}
	if v, _ := h.ns.Varz(nil); v != nil {
		out["published"], out["delivered"], out["slowConsumers"] = v.InMsgs, v.OutMsgs, v.SlowConsumers
	}
	return out
}

// reportSlowConsumers logs the clients NATS disconnected for falling too far behind (they reconnect and resync).
func (h *Hub) reportSlowConsumers(ctx context.Context) {
	t := time.NewTicker(10 * time.Second)
	defer t.Stop()
	var reported int64
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if v, _ := h.ns.Varz(nil); v != nil && v.SlowConsumers > reported {
				h.log.Warn("NATS: %d slow consumer(s) disconnected", v.SlowConsumers-reported)
				reported = v.SlowConsumers
			}
		}
	}
}
