package main

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestUpdateFormula(t *testing.T) {
	dir := t.TempDir()
	archives := filepath.Join(dir, "archives")
	if err := os.MkdirAll(archives, 0o755); err != nil {
		t.Fatal(err)
	}
	archive := filepath.Join(archives, "studio-hub-2.0.0-macos-arm64.zip")
	if err := os.WriteFile(archive, []byte("payload"), 0o644); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte("payload"))
	sha := hex.EncodeToString(sum[:])

	formula := filepath.Join(dir, "studio-hub.rb")
	src := `class StudioHub < Formula
  version "1.0.0"

  on_macos do
    on_arm do
      url "https://github.com/filiphanes/studio/releases/download/v1.0.0/studio-hub-1.0.0-macos-arm64.zip"
    end
    on_intel do
      url "https://github.com/filiphanes/studio/releases/download/v1.0.0/studio-hub-1.0.0-macos-amd64.zip"
    end
  end
end
`
	if err := os.WriteFile(formula, []byte(src), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := updateFormula(formula, archives, "2.0.0"); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(formula)
	if err != nil {
		t.Fatal(err)
	}
	got := string(b)
	for _, want := range []string{
		`version "2.0.0"`,
		`url "https://github.com/filiphanes/studio/releases/download/v2.0.0/studio-hub-2.0.0-macos-arm64.zip"`,
		`sha256 "` + sha + `"`,
		// A target with no archive keeps its lines.
		`studio-hub-1.0.0-macos-amd64.zip`,
	} {
		if !strings.Contains(got, want) {
			t.Errorf("formula does not contain %q:\n%s", want, got)
		}
	}

	// Running it again changes nothing (the url and sha256 lines are replaced in place).
	if err := updateFormula(formula, archives, "2.0.0"); err != nil {
		t.Fatal(err)
	}
	again, err := os.ReadFile(formula)
	if err != nil {
		t.Fatal(err)
	}
	if string(again) != got {
		t.Errorf("second run changed the formula:\n%s\n→\n%s", got, again)
	}
}
