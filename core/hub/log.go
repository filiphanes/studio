package hub

import (
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"time"
)

// Logger prints timestamped lines (dim time, ⚠ for warnings, ✖ for errors).
type Logger struct {
	mu  sync.Mutex
	out io.Writer
	err io.Writer
}

func NewLogger() *Logger { return &Logger{out: os.Stdout, err: os.Stderr} }

func (l *Logger) line(w io.Writer, mark, format string, a ...any) {
	stamp := time.Now().Format("15:04:05.000")
	l.mu.Lock()
	fmt.Fprintf(w, "\x1b[2m%s\x1b[0m %s%s\n", stamp, mark, fmt.Sprintf(format, a...))
	l.mu.Unlock()
}

func (l *Logger) Info(format string, a ...any)  { l.line(l.out, "", format, a...) }
func (l *Logger) Warn(format string, a ...any)  { l.line(l.err, "\x1b[33m⚠\x1b[0m ", format, a...) }
func (l *Logger) Error(format string, a ...any) { l.line(l.err, "\x1b[31m✖\x1b[0m ", format, a...) }

// natsLogger routes the embedded nats-server's log into ours: warnings and errors only, unless debug is on.
type natsLogger struct {
	log   *Logger
	debug bool
}

func (n natsLogger) Noticef(format string, v ...any) {
	if n.debug {
		n.log.Info("[nats] "+format, v...)
	}
}
func (n natsLogger) Warnf(format string, v ...any) {
	if strings.Contains(format, "not configured with TLS") {
		return // the hub is for a trusted LAN, like the rest of the studio (no TLS, no auth)
	}
	n.log.Warn("[nats] "+format, v...)
}
func (n natsLogger) Fatalf(format string, v ...any) { n.log.Error("[nats] "+format, v...) }
func (n natsLogger) Errorf(format string, v ...any) { n.log.Error("[nats] "+format, v...) }
func (n natsLogger) Debugf(format string, v ...any) {
	if n.debug {
		n.log.Info("[nats] "+format, v...)
	}
}
func (n natsLogger) Tracef(string, ...any) {}
