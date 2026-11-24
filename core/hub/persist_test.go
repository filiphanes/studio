package hub

import (
	"encoding/json"
	"testing"
)

func raw(s string) json.RawMessage { return json.RawMessage(s) }

func TestMigrateRenamedExtensions(t *testing.T) {
	got := migrateKV(map[string]json.RawMessage{
		"scripture.live":                 raw(`{"old":true}`),
		"bible.live":                     raw(`{"new":true}`),
		"config.scripture.targets":       raw(`[{"subject":"a","value":"text"}]`),
		"config.extensions.scripture":    raw(`{"enabled":false}`),
		"config.extensions.dmx-lighting": raw(`{"enabled":false}`),
		"config.extensions.media":        raw(`{"enabled":false}`),
		"dmx-lighting.state":             raw(`{"master":0.5}`),
		"lyrics.live":                    raw(`{"index":0}`),
	})

	want := map[string]string{
		"bible.live":           `{"new":true}`,
		"config.bible.targets": `[{"subject":"a","value":"text"}]`,
		"config.ext.bible":     `{"enabled":false}`,
		"config.ext.dmx":       `{"enabled":false}`,
		"config.ext.media":     `{"enabled":false}`,
		"dmx.state":            `{"master":0.5}`,
		"lyrics.live":          `{"index":0}`,
	}
	for key, value := range want {
		if string(got[key]) != value {
			t.Errorf("%s = %s, want %s", key, got[key], value)
		}
	}
	for _, old := range []string{"scripture.live", "config.scripture.targets", "config.extensions.scripture", "config.extensions.dmx-lighting", "config.extensions.media", "dmx-lighting.state"} {
		if _, exists := got[old]; exists {
			t.Errorf("old key %s still present after migration", old)
		}
	}
}

func TestMigrateKeymap(t *testing.T) {
	got := migrateKeymap(raw(`{
		"scripture.blank": ["h"],
		"bible.blank": ["b"],
		"dmx-lighting.blackout": ["x"],
		"open.scripture/operator": ["ctrl+1"],
		"open.dmx-lighting/faders": ["ctrl+2"],
		"lyrics.next": ["n"]
	}`))
	var ids map[string][]string
	if err := json.Unmarshal(got, &ids); err != nil {
		t.Fatal(err)
	}
	want := map[string]string{
		"bible.blank":         "b",
		"dmx.blackout":        "x",
		"open.bible/operator": "ctrl+1",
		"open.dmx/faders":     "ctrl+2",
		"lyrics.next":         "n",
	}
	for id, combo := range want {
		if len(ids[id]) != 1 || ids[id][0] != combo {
			t.Errorf("%s = %v, want [%s]", id, ids[id], combo)
		}
	}
	for _, old := range []string{"scripture.blank", "dmx-lighting.blackout", "open.scripture/operator", "open.dmx-lighting/faders"} {
		if _, exists := ids[old]; exists {
			t.Errorf("old action id %s still present after migration", old)
		}
	}
}
