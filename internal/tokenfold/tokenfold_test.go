package tokenfold

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/KurutoDenzeru/tersio/internal/hosts"
)

func TestUninstallRestoresRoutesAndRemovesBundles(t *testing.T) {
	home := t.TempDir()
	t.Setenv("TERSIO_HOME", home)
	agentDir := t.TempDir()
	t.Setenv("PI_CODING_AGENT", "true")
	t.Setenv("PI_CODING_AGENT_DIR", agentDir)
	if err := os.WriteFile(filepath.Join(agentDir, "settings.json"), []byte(`{"defaultProvider":"openai"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	models := filepath.Join(agentDir, "models.json")
	if err := os.WriteFile(models, []byte(`{"providers":{"openai":{"baseUrl":"https://api.example/v1"}}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	h, _ := hosts.Find("pi")
	if ok, detail := Route(h, true); !ok {
		t.Fatalf("Route(on): %s", detail)
	}
	raw, _ := os.ReadFile(models)
	if !strings.Contains(string(raw), ProxyURL) {
		t.Fatalf("route did not write the proxy URL: %s", raw)
	}
	bundle := filepath.Join(home, "tokenfold", "bundles", "pi-1.0.0")
	if err := os.MkdirAll(bundle, 0o755); err != nil {
		t.Fatal(err)
	}
	removed, err := Uninstall()
	if err != nil || !removed {
		t.Fatalf("Uninstall() = %v, %v, want removed", removed, err)
	}
	if _, err := os.Stat(filepath.Join(home, "tokenfold")); !os.IsNotExist(err) {
		t.Fatalf("tokenfold dir survived: %v", err)
	}
	raw, _ = os.ReadFile(models)
	if !strings.Contains(string(raw), "https://api.example/v1") || strings.Contains(string(raw), ProxyURL) {
		t.Fatalf("route was not restored: %s", raw)
	}
	if removed, err := Uninstall(); err != nil || removed {
		t.Fatalf("second Uninstall() = %v, %v, want not removed", removed, err)
	}
}
