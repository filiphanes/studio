package hub

import (
	"io/fs"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

// pollWatcher detects changes under the extensions folder by comparing size and mtime of every file. Polling
// is deliberate: it behaves the same on macOS, Windows and Linux, needs no file descriptor per file, and
// catches every way editors save. Changes are grouped per top-level folder and debounced (300 ms).
type pollWatcher struct {
	dir   string
	fn    func(changes map[string][]string) // top-level folder → changed files ("" = the folder itself)
	stop  chan struct{}
	once  sync.Once
	log   *Logger
	state map[string]fileStamp
}

type fileStamp struct {
	size  int64
	mtime int64
}

var ignoreRe = regexp.MustCompile(`(~|\.swp|\.swx|\.crswap)$|\.tmp(\.|$)`)

func newPollWatcher(dir string, every time.Duration, fn func(map[string][]string), log *Logger) *pollWatcher {
	w := &pollWatcher{dir: dir, fn: fn, stop: make(chan struct{}), log: log}
	if every <= 0 {
		return w
	}
	w.state = w.walk()
	go w.loop(every)
	return w
}

func (w *pollWatcher) Stop() { w.once.Do(func() { close(w.stop) }) }

func (w *pollWatcher) walk() map[string]fileStamp {
	out := map[string]fileStamp{}
	filepath.WalkDir(w.dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		rel, _ := filepath.Rel(w.dir, p)
		if rel == "." {
			return nil
		}
		name := d.Name()
		if strings.HasPrefix(name, ".") || name == "node_modules" {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		rel = filepath.ToSlash(rel)
		if d.IsDir() {
			if !strings.Contains(rel, "/") {
				out[rel+"/"] = fileStamp{} // a top-level folder appearing or vanishing matters too
			}
			return nil
		}
		if ignoreRe.MatchString(rel) {
			return nil
		}
		if info, err := d.Info(); err == nil {
			out[rel] = fileStamp{info.Size(), info.ModTime().UnixNano()}
		}
		return nil
	})
	return out
}

func (w *pollWatcher) loop(every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	pending := map[string]map[string]bool{} // dirName → files
	var debounce <-chan time.Time
	for {
		select {
		case <-w.stop:
			return
		case <-t.C:
			next := w.walk()
			changed := []string{}
			for p, s := range next {
				if old, ok := w.state[p]; !ok || old != s {
					changed = append(changed, p)
				}
			}
			for p := range w.state {
				if _, ok := next[p]; !ok {
					changed = append(changed, p)
				}
			}
			w.state = next
			for _, p := range changed {
				dirName, rest, _ := strings.Cut(p, "/")
				if pending[dirName] == nil {
					pending[dirName] = map[string]bool{}
				}
				pending[dirName][rest] = true
			}
			if len(changed) > 0 {
				debounce = time.After(300 * time.Millisecond)
			}
		case <-debounce:
			debounce = nil
			changes := map[string][]string{}
			for dirName, set := range pending {
				files := make([]string, 0, len(set))
				for f := range set {
					files = append(files, f)
				}
				slices.Sort(files)
				changes[dirName] = files
			}
			pending = map[string]map[string]bool{}
			w.fn(changes)
		}
	}
}
