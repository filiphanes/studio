package hub

import (
	"encoding/json"
	"testing"
)

// The reset endpoint is only allowed to return the embedded factory records: every bundled layout resolves,
// an unknown id does not, and the record keeps its own id and builtIn marker.
func TestBuiltInLayout(t *testing.T) {
	for _, id := range []string{"td-desk", "light", "worship", "graphics", "audio", "engineering"} {
		raw, ok := builtInLayout(id)
		if !ok {
			t.Fatalf("built-in layout %q not found", id)
		}
		var rec struct {
			ID      string `json:"id"`
			BuiltIn bool   `json:"builtIn"`
			Tree    any    `json:"tree"`
		}
		if err := json.Unmarshal(raw, &rec); err != nil {
			t.Fatalf("built-in layout %q is not valid JSON: %v", id, err)
		}
		if rec.ID != id || !rec.BuiltIn || rec.Tree == nil {
			t.Fatalf("built-in layout %q has an unexpected record: id=%q builtIn=%v tree=%v", id, rec.ID, rec.BuiltIn, rec.Tree)
		}
	}
	if _, ok := builtInLayout("not-a-layout"); ok {
		t.Fatal("an unknown layout id must not resolve")
	}
}
