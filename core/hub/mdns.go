package hub

import (
	"net"
	"os"

	"github.com/libp2p/zeroconf/v2"
)

// mDNS: <name>.local for the web UI (_http._tcp) and the NATS port (_nats._tcp), so devices and other hubs
// can find the studio without configuration.
func (h *Hub) startMDNS() {
	if !h.cfg.MDNS {
		return
	}
	host, _ := os.Hostname()
	ips := lanAddresses()
	reg := func(instance, service string, port int, txt []string) {
		s, err := zeroconf.RegisterProxy(instance, service, "local.", port, h.cfg.MDNSName, ips, txt, nil)
		if err != nil {
			h.log.Warn("mDNS: %v", err)
			return
		}
		h.mdns = append(h.mdns, s)
	}
	if len(ips) == 0 {
		h.log.Info("mDNS: no LAN address, %s.local is not advertised", h.cfg.MDNSName)
		return
	}
	reg("Studio Hub "+host, "_http._tcp", h.cfg.Port, []string{"path=/", "bus=/bus"})
	if addr, ok := h.ns.Addr().(*net.TCPAddr); ok {
		reg("Studio Hub NATS "+host, "_nats._tcp", addr.Port, []string{"kv=" + h.cfg.KVBucket})
	}
}

func lanAddresses() []string {
	out := []string{}
	ifaces, _ := net.Interfaces()
	for _, ifc := range ifaces {
		if ifc.Flags&net.FlagUp == 0 || ifc.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, _ := ifc.Addrs()
		for _, a := range addrs {
			if ipn, ok := a.(*net.IPNet); ok {
				if ip4 := ipn.IP.To4(); ip4 != nil && !ip4.IsLinkLocalUnicast() {
					out = append(out, ip4.String())
				}
			}
		}
	}
	return out
}
