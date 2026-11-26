package hub

import (
	"errors"
	"os/exec"
	"sync"
	"time"
)

// Supervisor runs one child process: a crash restarts it after an exponential backoff, which resets once a run
// has lasted stableAfter. Stop asks gracefully, then terminates, then kills.
type Supervisor struct {
	Launch        func() (*exec.Cmd, error) // a configured, not yet started command
	OnSpawn       func(cmd *exec.Cmd, restart bool)
	OnExit        func(ExitInfo) // called before Stop returns; must not wait for the supervisor
	ShouldRestart func() bool
	Graceful      func(cmd *exec.Cmd)

	mu          sync.Mutex
	cmd         *exec.Cmd
	exited      chan struct{}
	timer       *time.Timer
	launching   bool
	stopping    bool
	attempt     int
	restarts    int
	startedAt   time.Time
	lastCrashed bool
}

type ExitInfo struct {
	Code   int
	Signal string
	Uptime time.Duration
	Reason string // stopped | clean | crashed | failed (could not start)
	Delay  time.Duration
	PID    int
	Err    error
}

const (
	stableAfter = 15 * time.Second // a run this long resets the restart backoff
	termAfter   = 1500 * time.Millisecond
	killAfter   = 3 * time.Second
)

// backoff between restarts of a crashing backend.
var backoff = []time.Duration{500 * time.Millisecond, time.Second, 2 * time.Second, 5 * time.Second, 10 * time.Second, 20 * time.Second}

func (s *Supervisor) Running() bool { s.mu.Lock(); defer s.mu.Unlock(); return s.cmd != nil }
func (s *Supervisor) Pending() bool { s.mu.Lock(); defer s.mu.Unlock(); return s.timer != nil }
func (s *Supervisor) Restarts() int { s.mu.Lock(); defer s.mu.Unlock(); return s.restarts }
func (s *Supervisor) ResetBackoff() { s.mu.Lock(); s.attempt = 0; s.mu.Unlock() }

// Start launches the process unless it is running or a restart is scheduled.
func (s *Supervisor) Start() error {
	s.mu.Lock()
	if s.cmd != nil || s.timer != nil || s.launching {
		s.mu.Unlock()
		return nil
	}
	s.stopping = false
	s.launching = true
	s.mu.Unlock()
	// Launch runs unlocked: it may take its owner's locks, and the owner reads our state under them.
	cmd, err := s.Launch()
	if err == nil {
		err = cmd.Start()
	}
	s.mu.Lock()
	s.launching = false
	if err != nil {
		s.mu.Unlock()
		if s.OnExit != nil {
			s.OnExit(ExitInfo{Reason: "failed", Err: err, Code: -1})
		}
		return err
	}
	s.cmd = cmd
	s.exited = make(chan struct{})
	s.startedAt = time.Now()
	restart := s.lastCrashed
	exited := s.exited
	s.mu.Unlock()
	if s.OnSpawn != nil {
		s.OnSpawn(cmd, restart)
	}
	go s.wait(cmd, exited)
	return nil
}

func (s *Supervisor) wait(cmd *exec.Cmd, exited chan struct{}) {
	err := cmd.Wait()
	info := ExitInfo{Code: cmd.ProcessState.ExitCode(), Signal: exitSignal(cmd.ProcessState), PID: cmd.Process.Pid}
	var ee *exec.ExitError
	if err != nil && !errors.As(err, &ee) {
		info.Err = err
	}
	s.mu.Lock()
	s.cmd = nil
	info.Uptime = time.Since(s.startedAt)
	switch {
	case s.stopping:
		s.stopping = false
		s.lastCrashed = false
		info.Reason = "stopped"
	case info.Code == 0 && info.Signal == "":
		s.lastCrashed = false
		info.Reason = "clean"
	default:
		if info.Uptime > stableAfter {
			s.attempt = 0
		}
		info.Delay = backoff[min(s.attempt, len(backoff)-1)]
		s.attempt++
		s.restarts++
		s.lastCrashed = true
		info.Reason = "crashed"
		s.timer = time.AfterFunc(info.Delay, func() {
			s.mu.Lock()
			s.timer = nil
			s.mu.Unlock()
			if s.ShouldRestart == nil || s.ShouldRestart() {
				s.Start()
			}
		})
	}
	s.mu.Unlock()
	if s.OnExit != nil {
		s.OnExit(info)
	}
	close(exited)
}

// Kill sends SIGKILL (a simulated hard crash: the supervisor restarts it).
func (s *Supervisor) Kill() {
	s.mu.Lock()
	cmd := s.cmd
	s.mu.Unlock()
	if cmd != nil {
		cmd.Process.Kill()
	}
}

// Stop cancels a pending restart and stops the process gracefully; it returns once the process has exited.
func (s *Supervisor) Stop() {
	s.mu.Lock()
	if s.timer != nil {
		s.timer.Stop()
		s.timer = nil
	}
	cmd, exited := s.cmd, s.exited
	if cmd == nil {
		s.mu.Unlock()
		return
	}
	s.stopping = true
	s.mu.Unlock()
	if s.Graceful != nil {
		s.Graceful(cmd)
	}
	term := time.AfterFunc(termAfter, func() { terminate(cmd) })
	kill := time.AfterFunc(killAfter, func() { cmd.Process.Kill() })
	<-exited
	term.Stop()
	kill.Stop()
}
