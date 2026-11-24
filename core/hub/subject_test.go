package hub

import "testing"

// Same cases as the rules in public/subject.js.
func TestMatchSubject(t *testing.T) {
	cases := []struct {
		pattern, subject string
		want             bool
	}{
		{"a.b", "a.b", true},
		{">", "a", true},
		{">", "a.b.c", true},
		{"a.>", "a", false},
		{"a.>", "a.b", true},
		{"a.>", "a.b.c", true},
		{"a.*", "a.b", true},
		{"a.*", "a.b.c", false},
		{"a.*", "a", false},
		{"*.b", "a.b", true},
		{"*.b", "a.c", false},
		{"a.*.c", "a.b.c", true},
		{"a.*.c", "a.b.d", false},
		{"a.*.>", "a.b.c.d", true},
		{"a.*.>", "a.b", false},
		{"a.b.c", "a.b", false},
		{"a.b", "a.b.c", false},
		{"dmx.fader.*", "dmx.fader.3", true},
		{"dmx.fader.3", "dmx.fader.3", true},
		{"dmx.fader.3", "dmx.fader.4", false},
		{"panels.ograf.>", "panels.ograf.x", true},
		{"panels.ograf.>", "panels.ografx.x", false},
	}
	for _, c := range cases {
		if got := matchSubject(c.pattern, c.subject); got != c.want {
			t.Errorf("matchSubject(%q, %q) = %v, want %v", c.pattern, c.subject, got, c.want)
		}
	}
}

func TestValidSubject(t *testing.T) {
	for s, want := range map[string]bool{"a.b": true, "a..b": false, "": false, "a b": false, "a.*": false, "a.>": false, ".a": false} {
		if got := isValidSubject(s, false); got != want {
			t.Errorf("isValidSubject(%q) = %v", s, got)
		}
	}
	for s, want := range map[string]bool{"a.*": true, "a.>": true, "a.>.b": false, "a.b*": false, ">": true} {
		if got := isValidSubject(s, true); got != want {
			t.Errorf("isValidSubject(%q, wildcards) = %v", s, got)
		}
	}
	if !isValidKVKey("layouts.td-desk") || isValidKVKey("layouts.a:b") {
		t.Error("isValidKVKey")
	}
}

func TestNaturalLess(t *testing.T) {
	if !naturalLess("file2", "file10") || naturalLess("b", "A") || !naturalLess("a", "B") {
		t.Error("naturalLess")
	}
}
