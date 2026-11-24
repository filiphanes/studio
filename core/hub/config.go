package hub

import (
	"time"
)

// Config holds every setting; core/studio-hub fills it from flags and environment variables.
type Config struct {
	Version  string
	Root     string // the app: public/, ext/, sdk/ (a checkout, or the unpacked payload of a release build)
	Home     string // where the hub writes and where relative extension paths resolve (STUDIO_HOME)
	DataDir  string
	FilesDir string
	NatsDir  string
	ExtDir   string
	Packaged bool // running from the payload embedded in a release executable

	Port     int
	Bind     string
	MDNS     bool
	MDNSName string

	NatsHost     string
	NatsPort     int // -1: random
	NatsHTTPPort int // monitoring endpoint, 0 = off
	NatsWSPort   int // NATS over WebSocket: browsers connect here directly (-1: random)
	LeafPort     int // accept leafnode connections from other hubs, 0 = off
	LeafURLs     []string
	JSDomain     string
	KVBucket     string

	FilesMaxBytes int64
	SaveEvery     time.Duration
	WatchEvery    time.Duration
	NodeBin       string
	PythonBin     string

	natsURL    string // filled at start: what extension backends connect to
	natsWSPort int    // filled at start: the NATS WebSocket listener behind /nats
}
