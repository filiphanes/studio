package hub

import (
	"context"
	"time"
)

// Slow-consumer reports are logged; the hub publishes no periodic self-metrics and exposes no bus totals. The
// studio bus carries show data, not a dashboard.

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
