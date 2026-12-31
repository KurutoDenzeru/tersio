package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSaveAndLoadRoundTrip(t *testing.T) {
	t.Setenv("TERSIO_HOME", t.TempDir())
	s := Load()
	s.Set("comboDefault", "lite", "")
	s.Set("rtkDefault", false, "pi")
	if err := s.Save(); err != nil {
		t.Fatalf("save: %v", err)
	}
	got := Load()
	if got.String("comboDefault", "", "off") != "lite" {
		t.Fatalf("combo = %q, want lite", got.String("comboDefault", "", "off"))
	}
	if got.Bool("rtkDefault", "pi", true) {
		t.Fatal("pi override must win over the shared default")
	}
	if got.String("comboDefault", "pi", "off") != "lite" {
		t.Fatal("a host without its own key falls back to the shared value")
	}
}

func TestSaveKeepsABackup(t *testing.T) {
	t.Setenv("TERSIO_HOME", t.TempDir())
	s := Load()
	s.Set("currency", "USD", "")
	if err := s.Save(); err != nil {
		t.Fatal(err)
	}
	s.Set("currency", "PHP", "")
	if err := s.Save(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(SettingsFile() + ".bak"); err != nil {
		t.Fatalf("expected a .bak of the previous file: %v", err)
	}
	if filepath.Base(SettingsFile()) != "settings.json" {
		t.Fatalf("unexpected settings path: %s", SettingsFile())
	}
}

func TestBrokenFileReadsAsEmpty(t *testing.T) {
	t.Setenv("TERSIO_HOME", t.TempDir())
	if err := os.WriteFile(SettingsFile(), []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := Load(); len(got) != 0 {
		t.Fatalf("broken file must read as empty, got %v", got)
	}
}
