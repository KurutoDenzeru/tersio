package mcpconfig

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/KurutoDenzeru/tersio/internal/hosts"
)

func hostAt(id, dir string) hosts.Host {
	return hosts.Host{ID: id, Label: id, AgentDir: func() string { return dir }}
}

func readJSONFile(t *testing.T, path string) map[string]any {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]any{}
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("%s is not valid JSON: %v", path, err)
	}
	return out
}

func TestEnsureRemoveAndPresentRoundTrip(t *testing.T) {
	for _, tc := range []struct {
		id  string
		key string
	}{
		{"omp", "mcpServers"},
		{"pi", "mcpServers"},
		{"pig", "mcpServers"},
		{"opencode", "mcp"},
	} {
		t.Run(tc.id, func(t *testing.T) {
			dir := t.TempDir()
			h := hostAt(tc.id, dir)
			file := File(h)
			if file == "" {
				t.Fatal("expected a config file")
			}
			// Keep unrelated servers and settings intact.
			existing := map[string]any{
				tc.key:  map[string]any{"other": map[string]any{"command": "other"}},
				"theme": "dark",
			}
			body, _ := json.Marshal(existing)
			if err := os.WriteFile(file, body, 0o644); err != nil {
				t.Fatal(err)
			}
			if Present(h) {
				t.Fatal("tersio should not be present yet")
			}
			changedFile, changed := Ensure(h)
			if !changed || changedFile != file {
				t.Fatalf("Ensure = %q, %v", changedFile, changed)
			}
			if !Present(h) {
				t.Fatal("tersio should be present after Ensure")
			}
			if _, again := Ensure(h); again {
				t.Fatal("second Ensure should be a no-op")
			}
			data := readJSONFile(t, file)
			if data["theme"] != "dark" {
				t.Fatalf("unrelated setting lost: %#v", data)
			}
			servers, _ := data[tc.key].(map[string]any)
			if servers["other"] == nil || servers["tersio"] == nil {
				t.Fatalf("servers = %#v", servers)
			}
			entry, _ := servers["tersio"].(map[string]any)
			if tc.id == "opencode" {
				cmd, _ := entry["command"].([]any)
				if entry["type"] != "local" || len(cmd) != 2 || cmd[0] != "tersio" || cmd[1] != "mcp" {
					t.Fatalf("opencode entry = %#v", entry)
				}
			} else {
				if entry["command"] != "tersio" {
					t.Fatalf("entry = %#v", entry)
				}
				args, _ := entry["args"].([]any)
				if len(args) != 1 || args[0] != "mcp" {
					t.Fatalf("entry args = %#v", entry)
				}
			}
			if _, removed := Remove(h); !removed {
				t.Fatal("Remove should report a change")
			}
			if Present(h) {
				t.Fatal("tersio should be gone after Remove")
			}
			if _, again := Remove(h); again {
				t.Fatal("second Remove should be a no-op")
			}
			data = readJSONFile(t, file)
			servers, _ = data[tc.key].(map[string]any)
			if servers["other"] == nil {
				t.Fatal("Remove dropped an unrelated server")
			}
		})
	}
}

func TestHostsWithoutMCPConfigAreNoOps(t *testing.T) {
	for _, id := range []string{"dsh", "codex", "claude"} {
		h := hostAt(id, t.TempDir())
		if File(h) != "" {
			t.Fatalf("%s should have no MCP config file", id)
		}
		if file, changed := Ensure(h); file != "" || changed {
			t.Fatalf("%s Ensure = %q, %v", id, file, changed)
		}
		if Present(h) {
			t.Fatalf("%s Present should be false", id)
		}
		if file, changed := Remove(h); file != "" || changed {
			t.Fatalf("%s Remove = %q, %v", id, file, changed)
		}
	}
}

func TestEnsureCreatesMissingFileAndRecoversFromBadJSON(t *testing.T) {
	dir := t.TempDir()
	h := hostAt("pi", dir)
	file := File(h)
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte("{not json"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, changed := Ensure(h); !changed {
		t.Fatal("Ensure should overwrite a corrupt config")
	}
	if !Present(h) {
		t.Fatal("tersio entry missing after recovery")
	}
}
