package hub

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/nats-io/nats.go"
)

// A backend's process lifecycle: how it is launched (runtime.go resolves the command), its environment, its
// output, and what its readiness and exit mean for the extension's status record. Nothing here knows what a
// backend publishes; everyone who cares about a backend's state reads ext.<id>.

type lineWriter struct {
	buf []byte
	fn  func(string)
}

func (w *lineWriter) Write(p []byte) (int, error) {
	w.buf = append(w.buf, p...)
	for {
		i := bytes.IndexByte(w.buf, '\n')
		if i < 0 {
			if len(w.buf) > 64*1024 {
				w.fn(string(w.buf))
				w.buf = w.buf[:0]
			}
			return len(p), nil
		}
		w.fn(strings.TrimRight(string(w.buf[:i]), "\r"))
		w.buf = w.buf[i+1:]
	}
}

func (m *Manager) supervisor(ext *extension) *Supervisor {
	if ext.sup != nil {
		return ext.sup
	}
	ext.sup = &Supervisor{
		Launch: func() (*exec.Cmd, error) {
			m.mu.RLock()
			spec, err := resolveBackend(m.cfg, ext)
			m.mu.RUnlock()
			if err != nil {
				return nil, err
			}
			cmd := exec.Command(spec.Path, spec.Args...)
			cmd.Dir = m.cfg.Home
			cmd.Env = m.childEnv(ext, spec)
			cmd.Stdout = &lineWriter{fn: func(l string) { m.log.Info("[%s] %s", ext.id, l) }}
			cmd.Stderr = &lineWriter{fn: func(l string) {
				m.log.Error("[%s] %s", ext.id, l)
				m.mu.Lock()
				ext.stderrTail = append(ext.stderrTail, l)
				if len(ext.stderrTail) > 30 {
					ext.stderrTail = ext.stderrTail[1:]
				}
				m.mu.Unlock()
			}}
			stdin, err := cmd.StdinPipe()
			if err != nil {
				return nil, err
			}
			setProcAttr(cmd)
			m.mu.Lock()
			ext.stdin, ext.runtime = stdin, spec.Runtime
			m.mu.Unlock()
			return cmd, nil
		},
		OnSpawn: func(cmd *exec.Cmd, restart bool) {
			m.mu.Lock()
			defer m.mu.Unlock()
			ext.status = "starting"
			if restart {
				ext.status = "restarting"
			}
			ext.stderrTail = nil
			ext.startedAt = time.Now().UnixMilli()
			ext.pid = cmd.Process.Pid
			m.publish(ext)
		},
		OnExit: func(e ExitInfo) { m.onExit(ext, e) },
		ShouldRestart: func() bool {
			m.mu.RLock()
			defer m.mu.RUnlock()
			return !m.shuttingDown && m.exts[ext.id] == ext && m.isEnabled(ext)
		},
		Graceful: func(cmd *exec.Cmd) {
			m.nc.Publish("ext."+ext.id+".shutdown", nil)
			m.mu.RLock()
			stdin := ext.stdin
			m.mu.RUnlock()
			if stdin != nil {
				stdin.Close()
			}
		},
	}
	return ext.sup
}

func (m *Manager) childEnv(ext *extension, spec *launchSpec) []string {
	var config any = map[string]any{}
	if len(ext.manifest.Config) > 0 {
		config = ext.manifest.Config
	}
	info, _ := json.Marshal(map[string]any{
		"id": ext.id, "name": ext.manifest.name(ext.id), "version": ext.manifest.version(),
		"dir": ext.dirPath, "backendPath": spec.Entry, "runtime": spec.Runtime, "config": config,
		"i18n": ext.manifest.I18n, "locales": localeLangs(ext.dirPath),
	})
	env := []string{}
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, "STUDIO_EXTENSION") {
			env = append(env, kv)
		}
	}
	env = append(env,
		"STUDIO_EXTENSION="+string(info),
		"STUDIO_EXTENSION_ID="+ext.id,
		"STUDIO_NATS_URL="+m.cfg.natsURL,
		fmt.Sprintf("STUDIO_NATS_WS_URL=ws://127.0.0.1:%d", m.cfg.natsWSPort),
		"STUDIO_KV_BUCKET="+m.cfg.KVBucket,
		"STUDIO_FILES_DIR="+m.cfg.FilesDir,
		fmt.Sprintf("STUDIO_HTTP_URL=http://127.0.0.1:%d", m.cfg.Port),
		"STUDIO_HOME="+m.cfg.Home,
	)
	return env
}

// start launches the backend; a launch failure is recorded by onExit.
func (m *Manager) start(ext *extension) { m.supervisor(ext).Start() }

func (m *Manager) stop(ext *extension) {
	if ext.sup != nil {
		ext.sup.Stop()
	}
}

func (m *Manager) onReady(msg *nats.Msg) {
	id := strings.TrimSuffix(strings.TrimPrefix(msg.Subject, "ext."), ".ready")
	var body struct {
		PID int `json:"pid"`
	}
	json.Unmarshal(payloadJSON(msg.Data, msg.Header.Get("Content-Type")), &body)
	m.mu.Lock()
	defer m.mu.Unlock()
	ext := m.exts[id]
	if ext == nil || (ext.status != "starting" && ext.status != "restarting") || (body.PID != 0 && ext.pid != 0 && body.PID != ext.pid) {
		return
	}
	recovered := ext.status == "restarting" // the supervisor relaunched it after a crash
	ext.status = "running"
	m.log.Info("[%s] backend running (pid %d, %s)", ext.id, ext.pid, ext.runtime)
	m.publish(ext)
	if recovered {
		publishEvent(m.nc, ext.id, "recovered", Event{Level: "info", Code: "recovered", Message: "backend running again", Address: "ext." + ext.id})
	}
}

func (m *Manager) onExit(ext *extension, e ExitInfo) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if e.Reason == "failed" {
		ext.status = "crashed"
		msg := e.Err.Error()
		ext.lastError = &msg
		ext.pid = 0
		m.log.Error("[%s] %s", ext.id, msg)
		m.publish(ext)
		publishEvent(m.nc, ext.id, "crashed", Event{Level: "error", Code: "start-failed", Message: msg, Address: "ext." + ext.id})
		return
	}
	ext.stdin = nil
	ext.pid = 0
	ext.lastExit = map[string]any{"code": e.Code, "signal": nullable(e.Signal), "at": time.Now().UnixMilli()}
	switch {
	case e.Reason == "stopped" || m.shuttingDown:
		ext.status = "stopped"
		if !m.isEnabled(ext) {
			ext.status = "disabled"
		}
		if !m.shuttingDown {
			m.publish(ext)
		}
	case e.Reason == "clean":
		ext.status = "stopped"
		m.log.Info("[%s] backend exited cleanly", ext.id)
		m.publish(ext)
	default:
		ext.status = "crashed"
		why := strings.Join(ext.stderrTail[max(0, len(ext.stderrTail)-12):], "\n")
		how := orStr(e.Signal, fmt.Sprintf("exit code %d", e.Code))
		if why == "" {
			why = "terminated by " + how
		}
		ext.lastError = &why
		m.log.Warn("[%s] backend crashed (%s); restarting in %v", ext.id, how, e.Delay)
		m.publish(ext)
		publishEvent(m.nc, ext.id, "crashed", Event{Level: "error", Code: "crashed", Address: "ext." + ext.id,
			Message: fmt.Sprintf("backend crashed (%s); restarting in %v", how, e.Delay.Round(time.Millisecond)),
			Data:    map[string]any{"stderr": why, "restartIn": e.Delay.Milliseconds()}})
	}
}
