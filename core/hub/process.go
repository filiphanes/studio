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
			ext.stdin = stdin
			m.mu.Unlock()
			return cmd, nil
		},
		OnSpawn: func(cmd *exec.Cmd, restart bool) {
			m.mu.Lock()
			ext.status = "starting"
			if restart {
				ext.status = "restarting"
			}
			ext.stderrTail = nil
			ext.startedAt = time.Now().UnixMilli()
			ext.pid = cmd.Process.Pid
			u := m.statusUpdateLocked(ext)
			m.mu.Unlock()
			m.writeStatus(u)
		},
		OnExit: func(e ExitInfo) { m.onExit(ext, e) },
		ShouldRestart: func() bool {
			m.mu.RLock()
			defer m.mu.RUnlock()
			return !m.shuttingDown && m.exts[ext.id] == ext && ext.enabled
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
	m.mu.RLock() // the manifest is replaced by discovery and reload: copy the parts used here
	man, dirPath := ext.manifest, ext.dirPath
	m.mu.RUnlock()
	var config any = map[string]any{}
	if len(man.Config) > 0 {
		config = man.Config
	}
	info, _ := json.Marshal(map[string]any{
		"id": ext.id, "name": man.name(ext.id), "version": man.version(),
		"dir": dirPath, "backendPath": spec.Entry, "runtime": spec.Runtime, "config": config,
		"i18n": man.I18n, "locales": localeLangs(dirPath),
	})
	env := []string{}
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, "STUDIO_EXTENSION") {
			env = append(env, kv)
		}
	}
	env = append(env,
		"STUDIO_EXTENSION="+string(info),
		"STUDIO_NATS_URL="+m.cfg.natsURL,
		fmt.Sprintf("STUDIO_NATS_WS_URL=ws://127.0.0.1:%d", m.cfg.natsWSPort),
		"STUDIO_KV_BUCKET="+m.cfg.KVBucket,
		"STUDIO_FILES_DIR="+m.cfg.FilesDir,
		"STUDIO_FILES_TOKEN="+m.FilesToken(ext.id),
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
	ext := m.exts[id]
	if ext == nil || (ext.status != "starting" && ext.status != "restarting") || (body.PID != 0 && ext.pid != 0 && body.PID != ext.pid) {
		m.mu.Unlock()
		return
	}
	recovered := ext.status == "restarting" // the supervisor relaunched it after a crash
	ext.status = "running"
	pid := ext.pid
	u := m.statusUpdateLocked(ext)
	m.mu.Unlock()
	m.log.Info("[%s] backend running (pid %d)", id, pid)
	m.writeStatus(u)
	if recovered {
		publishEvent(m.nc, id, "recovered", Event{Level: "info", Code: "recovered", Message: "backend running again", Address: "ext." + id})
	}
}

func (m *Manager) onExit(ext *extension, e ExitInfo) {
	if e.Reason == "failed" {
		msg := e.Err.Error()
		m.mu.Lock()
		ext.status = "crashed"
		ext.lastError = &msg
		ext.pid = 0
		u := m.statusUpdateLocked(ext)
		m.mu.Unlock()
		m.log.Error("[%s] %s", ext.id, msg)
		m.writeStatus(u)
		publishEvent(m.nc, ext.id, "crashed", Event{Level: "error", Code: "start-failed", Message: msg, Address: "ext." + ext.id})
		return
	}
	m.mu.Lock()
	ext.stdin = nil
	ext.pid = 0
	shutting := m.shuttingDown
	write := true
	why, how := "", ""
	switch {
	case e.Reason == "stopped" || shutting:
		ext.status = "stopped"
		if !ext.enabled {
			ext.status = "disabled"
		}
		write = !shutting
	case e.Reason == "clean":
		ext.status = "stopped"
	default:
		ext.status = "crashed"
		why = strings.Join(ext.stderrTail[max(0, len(ext.stderrTail)-12):], "\n")
		how = orStr(e.Signal, fmt.Sprintf("exit code %d", e.Code))
		if why == "" {
			why = "terminated by " + how
		}
		ext.lastError = &why
	}
	var u statusUpdate
	if write {
		u = m.statusUpdateLocked(ext)
	}
	m.mu.Unlock()
	if write {
		m.writeStatus(u)
	}
	switch {
	case e.Reason == "stopped" || shutting:
		// Stop is the normal path: the status write above is all there is to do.
	case e.Reason == "clean":
		m.log.Info("[%s] backend exited cleanly", ext.id)
	default:
		m.log.Warn("[%s] backend crashed (%s); restarting in %v", ext.id, how, e.Delay)
		publishEvent(m.nc, ext.id, "crashed", Event{Level: "error", Code: "crashed", Address: "ext." + ext.id,
			Message: fmt.Sprintf("backend crashed (%s); restarting in %v", how, e.Delay.Round(time.Millisecond)),
			Data:    map[string]any{"stderr": why, "restartIn": e.Delay.Milliseconds()}})
	}
}
