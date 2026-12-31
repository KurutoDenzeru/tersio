package tree

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/KurutoDenzeru/tersio/internal/hosts"
)

func TestInstallChecksAndRemove(t *testing.T) {
	source := t.TempDir()
	if err := os.MkdirAll(filepath.Join(source, "extensions", "shared"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, rel := range Files {
		path := filepath.Join(source, "extensions", filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("// "+rel+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	agentDir := t.TempDir()
	t.Setenv("PI_CODING_AGENT", "true")
	t.Setenv("PI_CODING_AGENT_DIR", agentDir)
	pi, _ := hosts.Find("pi")
	if missing := Missing(pi); len(missing) != len(FilesFor("pi")) {
		t.Fatalf("a fresh dir must miss every file, got %d", len(missing))
	}
	written, err := Install(pi, source, false)
	if err != nil {
		t.Fatalf("install: %v", err)
	}
	if len(written) != len(FilesFor("pi")) {
		t.Fatalf("wrote %d files, want %d", len(written), len(FilesFor("pi")))
	}
	if missing := Missing(pi); len(missing) != 0 {
		t.Fatalf("install must leave nothing missing: %v", missing)
	}
	if stale := Stale(pi, source); len(stale) != 0 {
		t.Fatalf("install must leave nothing stale: %v", stale)
	}
	if _, err := os.Stat(filepath.Join(agentDir, "extensions", "rtk", "package.json")); err != nil {
		t.Fatalf("pi tree must carry the rtk manifest: %v", err)
	}
	removed, err := Remove(pi, false)
	if err != nil {
		t.Fatalf("remove: %v", err)
	}
	if len(removed) != len(FilesFor("pi")) {
		t.Fatalf("removed %d files, want %d", len(removed), len(FilesFor("pi")))
	}
}

func TestDryRunWritesNothing(t *testing.T) {
	source := t.TempDir()
	if err := os.MkdirAll(filepath.Join(source, "extensions"), 0o755); err != nil {
		t.Fatal(err)
	}
	agentDir := t.TempDir()
	t.Setenv("PI_CODING_AGENT", "true")
	t.Setenv("PI_CODING_AGENT_DIR", agentDir)
	pi, _ := hosts.Find("pi")
	if _, err := Install(pi, source, true); err != nil {
		t.Fatalf("dry run: %v", err)
	}
	if _, err := os.Stat(filepath.Join(agentDir, "extensions")); err == nil {
		t.Fatal("dry run must not create the extensions dir")
	}
}
