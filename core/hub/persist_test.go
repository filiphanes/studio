package hub

import "testing"

func TestPersisted(t *testing.T) {
	exts := map[string][]string{"media": {"media.*.live", "media.*.position"}}
	cases := []struct {
		key  string
		want bool
	}{
		{"layout.worship", true},
		{"config.lyrics", true},
		{"channel.media.main", true},
		{"timer.onair", true},
		{"keymap.lyrics.next", true},
		{"media.program.file", true},
		{"media.program.volume", true},
		{"media.program.live", false},
		{"media.program.live.nested", false},
		{"media.program.position", false},
		{"unknown.key", false},
		{"media", false},
		{"", false},
	}
	for _, c := range cases {
		if got := persisted(c.key, exts); got != c.want {
			t.Errorf("persisted(%q) = %v, want %v", c.key, got, c.want)
		}
	}
}
