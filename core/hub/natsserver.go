package hub

import (
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/nats-io/nats-server/v2/server"
	"github.com/nats-io/nats.go"
)

const maxPayload = 8 * 1024 * 1024

// startNATS runs the bus: a real nats-server inside the hub process, with JetStream for the KV bucket.
// Extension backends (any language) and other NATS clients connect to it over TCP; the hub itself and
// every browser gateway connect in-process.
func startNATS(cfg *Config, log *Logger) (*server.Server, error) {
	host, _ := os.Hostname()
	name := "studio-hub-" + sanitizeName(host)
	opts := &server.Options{
		ServerName:         name,
		Host:               cfg.NatsHost,
		Port:               cfg.NatsPort,
		MaxPayload:         maxPayload,
		JetStream:          true,
		StoreDir:           filepath.Join(cfg.NatsDir, "hub"), // memory-only KV: JetStream keeps just its bookkeeping here
		JetStreamMaxMemory: -1,
		NoSigs:             true,
		HTTPPort:           cfg.NatsHTTPPort,
	}
	// Browsers speak NATS over WebSocket straight to this listener (they find the port in /api/info).
	// /nats on the HTTP port is a byte-pipe fallback to it, for HTTPS pages or when only that port is reachable.
	opts.Websocket = server.WebsocketOpts{Host: cfg.NatsHost, Port: cfg.NatsWSPort, NoTLS: true}
	if cfg.LeafPort != 0 || len(cfg.LeafURLs) > 0 {
		// Leafnodes link several hubs (or a central NATS) into one subject space. Every hub keeps its own
		// JetStream (and so its own KV bucket): a domain keeps their JetStream APIs apart.
		opts.JetStreamDomain = cfg.JSDomain
		if cfg.LeafPort != 0 {
			opts.LeafNode.Host = cfg.NatsHost
			opts.LeafNode.Port = cfg.LeafPort
		}
		for _, raw := range cfg.LeafURLs {
			u, err := url.Parse(raw)
			if err != nil {
				return nil, fmt.Errorf("NATS leafnode URL %q: %w", raw, err)
			}
			opts.LeafNode.Remotes = append(opts.LeafNode.Remotes, &server.RemoteLeafOpts{URLs: []*url.URL{u}})
		}
	}
	if err := os.MkdirAll(cfg.NatsDir, 0o755); err != nil {
		return nil, err
	}
	if old := filepath.Join(cfg.NatsDir, "jetstream"); exists(old) {
		log.Info("%s is the file store of the earlier Node hub's nats-server; the hub no longer uses it (delete it when you don't need it)", old)
	}
	ns, err := server.NewServer(opts)
	if err != nil {
		return nil, fmt.Errorf("NATS: %w", err)
	}
	ns.SetLoggerV2(natsLogger{log: log, debug: os.Getenv("STUDIO_NATS_DEBUG") == "1"}, false, false, false)
	go ns.Start()
	if !ns.ReadyForConnections(15 * time.Second) {
		ns.Shutdown()
		if cfg.NatsPort > 0 && portInUse(cfg.NatsHost, cfg.NatsPort) {
			return nil, fmt.Errorf("NATS port %d is already in use (another hub or nats-server?). Set NATS_PORT to choose another", cfg.NatsPort)
		}
		if cfg.NatsWSPort > 0 && portInUse(cfg.NatsHost, cfg.NatsWSPort) {
			return nil, fmt.Errorf("NATS WebSocket port %d is already in use. Set NATS_WS_PORT to choose another", cfg.NatsWSPort)
		}
		return nil, fmt.Errorf("NATS server did not start")
	}
	if opts.Websocket.Port <= 0 {
		ns.Shutdown()
		return nil, fmt.Errorf("NATS WebSocket listener did not start")
	}
	cfg.natsWSPort = opts.Websocket.Port // nats-server writes the port it bound back into the options
	return ns, nil
}

func portInUse(host string, port int) bool {
	if host == "0.0.0.0" || host == "" {
		host = "127.0.0.1"
	}
	c, err := net.DialTimeout("tcp", net.JoinHostPort(host, fmt.Sprint(port)), 300*time.Millisecond)
	if err == nil {
		c.Close()
		return true
	}
	return false
}

// localNATSURL is the URL extension backends on this machine use.
func localNATSURL(ns *server.Server) string {
	addr, ok := ns.Addr().(*net.TCPAddr)
	if !ok {
		return ""
	}
	return fmt.Sprintf("nats://127.0.0.1:%d", addr.Port)
}

// inProcess opens a client connection that never touches the network stack.
func inProcess(ns *server.Server, name string, extra ...nats.Option) (*nats.Conn, error) {
	opts := append([]nats.Option{
		nats.InProcessServer(ns),
		nats.Name(name),
		nats.MaxReconnects(-1),
		nats.NoCallbacksAfterClientClose(),
	}, extra...)
	return nats.Connect("", opts...)
}

var nameRe = regexp.MustCompile(`[^A-Za-z0-9_-]+`)

func sanitizeName(s string) string {
	s = strings.Trim(nameRe.ReplaceAllString(s, "-"), "-")
	if s == "" {
		return "hub"
	}
	return s
}
