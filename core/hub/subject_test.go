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
		{"playout.layer.*", "playout.layer.3", true},
		{"playout.layer.3", "playout.layer.3", true},
		{"playout.layer.3", "playout.layer.4", false},
		{"panel.ograf.>", "panel.ograf.x", true},
		{"panel.ograf.>", "panel.ografx.x", false},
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
	if !isValidKVKey("layout.td-desk") || isValidKVKey("layout.a:b") {
		t.Error("isValidKVKey")
	}
}

// isValidKVKey no longer guards every hub-side Put (keys there are hub-built); it guards the trust boundaries:
// state.json on restore (boot-only) and a client-supplied id (hub.layout.reset). It must not allocate.
func BenchmarkIsValidKVKey(b *testing.B) {
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		if !isValidKVKey("channel.media.program") {
			b.Fatal("valid key rejected")
		}
	}
}

func BenchmarkIsValidSubject(b *testing.B) {
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		if !isValidSubject("media.program", false) {
			b.Fatal("valid subject rejected")
		}
	}
}

func TestValidSubjectEdges(t *testing.T) {
	cases := []struct {
		s         string
		wildcards bool
		want      bool
	}{
		{".", false, false},
		{"a.", false, false},
		{".a", false, false},
		{"a..b", false, false},
		{"a.b.", false, false},
		{"a b", false, false},
		{"a.\tb", false, false},
		{"a\u00a0b", false, false}, // NBSP is a unicode space, as with strings.IndexFunc(unicode.IsSpace)
		{"a*b", true, false},
		{"*", true, true},
		{">", true, true},
		{"*.>", true, true},
		{"a.>.b", true, false},
		{"a.>", false, false},
		{"a.b", true, true},
		{string(make([]byte, 256)), false, false}, // over the 255-byte limit
	}
	for _, c := range cases {
		if got := isValidSubject(c.s, c.wildcards); got != c.want {
			t.Errorf("isValidSubject(%q, %v) = %v, want %v", c.s, c.wildcards, got, c.want)
		}
	}
	for _, key := range []string{"a.b", "layout.td-desk", "media.main.file", "a/b=c-d_e"} {
		if !isValidKVKey(key) {
			t.Errorf("isValidKVKey(%q) = false", key)
		}
	}
	for _, key := range []string{"", ".a", "a.", "a b", "a:b", "a*b", "a>b", "a/b$", "\u00e9"} {
		if isValidKVKey(key) {
			t.Errorf("isValidKVKey(%q) = true", key)
		}
	}
}

// A client-supplied id may only extend a key prefix by one token: no extra level, wildcard, space or
// punctuation that would name a different key.
func TestIsKeyToken(t *testing.T) {
	for _, s := range []string{"worship", "td-desk", "layer_2", "2024", "a/b"} {
		if !isKeyToken(s) {
			t.Errorf("isKeyToken(%q) = false", s)
		}
	}
	for _, s := range []string{"", ".", "a.b", "a.b.c", "a b", "a\tb", "*", ">", "a*", "a>", "a:b", "\u00e9"} {
		if isKeyToken(s) {
			t.Errorf("isKeyToken(%q) = true", s)
		}
	}
}

func TestNaturalLess(t *testing.T) {
	if !naturalLess("file2", "file10") || naturalLess("b", "A") || !naturalLess("a", "B") {
		t.Error("naturalLess")
	}
}
