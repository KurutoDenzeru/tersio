package install

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/KurutoDenzeru/tersio/internal/config"
	"github.com/KurutoDenzeru/tersio/internal/hosts"
	"github.com/KurutoDenzeru/tersio/internal/mcpconfig"
	"github.com/KurutoDenzeru/tersio/internal/tree"
)

func TestParseDefaultsFlags(t *testing.T) {
	opts, err := parse([]string{"--combo-default", "balanced", "--rtk-default", "off", "--codegraph-sync", "5m"})
	if err != nil {
		t.Fatal(err)
	}
	if opts.combo != "balanced" || opts.rtk != "off" || opts.codegraphSync != "5m" {
		t.Fatalf("unexpected parse: %+v", opts)
	}
}

func TestParseRejectsBadValues(t *testing.T) {
	for _, args := range [][]string{
		{"--combo-default", "huge"},
		{"--caveman-default", "nope"},
		{"--rtk-default", "maybe"},
		{"--codegraph-sync", "weekly"},
		{"--host", "nope"},
		{"--combo-default"},
	} {
		if _, err := parse(args); err == nil {
			t.Fatalf("parse(%v) should fail", args)
		}
	}
}

func TestWriteDefaultsComboPreset(t *testing.T) {
	t.Setenv("TERSIO_HOME", t.TempDir())
	writeDefaults("pi", options{combo: "balanced"})
	settings := config.Load()
	if got := settings.String("comboDefault", "pi", ""); got != "balanced" {
		t.Fatalf("comboDefault = %q, want balanced", got)
	}
	if got := settings.String("cavemanDefault", "pi", ""); got != "full" {
		t.Fatalf("cavemanDefault = %q, want full (balanced preset)", got)
	}
	if got := settings.String("ponytailDefault", "pi", ""); got != "full" {
		t.Fatalf("ponytailDefault = %q, want full (balanced preset)", got)
	}
	if got := settings.Bool("rtkDefault", "pi", false); !got {
		t.Fatal("rtkDefault should be on for the balanced preset")
	}
	if got := settings.String("tokenfoldDefault", "pi", ""); got != "off" {
		t.Fatalf("tokenfoldDefault = %q, want off (opt-in stays off)", got)
	}
}

func TestWriteDefaultsExplicitFlagBeatsPreset(t *testing.T) {
	t.Setenv("TERSIO_HOME", t.TempDir())
	writeDefaults("pi", options{combo: "max", caveman: "lite", rtk: "off"})
	settings := config.Load()
	if got := settings.String("cavemanDefault", "pi", ""); got != "lite" {
		t.Fatalf("cavemanDefault = %q, want lite (explicit flag wins)", got)
	}
	if got := settings.Bool("rtkDefault", "pi", true); got {
		t.Fatal("rtkDefault should be off (explicit flag wins over max preset)")
	}
	if got := settings.String("ponytailDefault", "pi", ""); got != "ultra" {
		t.Fatalf("ponytailDefault = %q, want ultra (max preset)", got)
	}
}

func TestWriteDefaultsKeepsExistingValues(t *testing.T) {
	t.Setenv("TERSIO_HOME", t.TempDir())
	settings := config.Load()
	settings.Set("cavemanDefault", "ultra", "pi")
	if err := settings.Save(); err != nil {
		t.Fatal(err)
	}
	writeDefaults("pi", options{})
	if got := config.Load().String("cavemanDefault", "pi", ""); got != "ultra" {
		t.Fatalf("cavemanDefault = %q, want existing ultra kept", got)
	}
}

func setupPi(t *testing.T) (hosts.Host, string) {
	t.Helper()
	root, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("TERSIO_HOME", t.TempDir())
	t.Setenv("TERSIO_SOURCE", root)
	agentDir := t.TempDir()
	t.Setenv("PI_CODING_AGENT", "true")
	t.Setenv("PI_CODING_AGENT_DIR", agentDir)
	h, ok := hosts.Find("pi")
	if !ok {
		t.Fatal("pi host missing")
	}
	return h, agentDir
}

func TestInstallAndUninstallRoundTrip(t *testing.T) {
	h, agentDir := setupPi(t)
	if code := Run([]string{"--host", "pi", "--yes"}); code != 0 {
		t.Fatalf("install exit = %d", code)
	}
	if missing := tree.Missing(h); len(missing) != 0 {
		t.Fatalf("install left %d files missing: %v", len(missing), missing)
	}
	if _, err := os.Stat(filepath.Join(agentDir, "extensions", "caveman", "index.ts")); err != nil {
		t.Fatalf("extension tree not written: %v", err)
	}
	if !mcpconfig.Present(h) {
		t.Fatal("install did not write the MCP entry")
	}
	raw, err := os.ReadFile(mcpconfig.File(h))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "\"tersio\"") || !strings.Contains(string(raw), "\"mcp\"") {
		t.Fatalf("MCP entry missing from %s:\n%s", mcpconfig.File(h), raw)
	}
	settings := config.Load()
	if got := settings.String("comboDefault", "pi", ""); got != "lite" {
		t.Fatalf("comboDefault = %q, want lite", got)
	}
	if got := settings.String("tokenfoldDefault", "pi", ""); got != "off" {
		t.Fatalf("tokenfoldDefault = %q, want off", got)
	}
	ponytail := filepath.Join(agentDir, "ponytail")
	if err := os.MkdirAll(ponytail, 0o755); err != nil {
		t.Fatal(err)
	}

	if code := RunUninstall([]string{"--host", "pi", "--yes"}); code != 0 {
		t.Fatalf("uninstall exit = %d", code)
	}
	if missing := tree.Missing(h); len(missing) != len(tree.FilesFor("pi")) {
		t.Fatalf("uninstall left %d/%d files", len(missing), len(tree.FilesFor("pi")))
	}
	if mcpconfig.Present(h) {
		t.Fatal("uninstall did not remove the MCP entry")
	}
	if _, err := os.Stat(ponytail); !os.IsNotExist(err) {
		t.Fatalf("uninstall kept the copied ponytail dir: %v", err)
	}
	if section := config.Load().HostSection("pi"); len(section) != 0 {
		t.Fatalf("uninstall kept host defaults: %#v", section)
	}
}

func TestInstallDryRunWritesNothingAndNoMcpSkipsEntry(t *testing.T) {
	h, agentDir := setupPi(t)
	if code := Run([]string{"--host", "pi", "--yes", "--dry-run"}); code != 0 {
		t.Fatalf("dry-run exit = %d", code)
	}
	if _, err := os.Stat(filepath.Join(agentDir, "extensions")); !os.IsNotExist(err) {
		t.Fatalf("dry-run wrote the extension tree: %v", err)
	}
	if _, err := os.Stat(mcpconfig.File(h)); !os.IsNotExist(err) {
		t.Fatalf("dry-run wrote the MCP config: %v", err)
	}
	if section := config.Load().HostSection("pi"); len(section) != 0 {
		t.Fatalf("dry-run wrote defaults: %#v", section)
	}

	if code := Run([]string{"--host", "pi", "--yes", "--no-mcp"}); code != 0 {
		t.Fatalf("install exit = %d", code)
	}
	if len(tree.Missing(h)) != 0 {
		t.Fatal("--no-mcp install did not write the tree")
	}
	if mcpconfig.Present(h) {
		t.Fatal("--no-mcp still wrote the MCP entry")
	}
}

func TestInstallOpencodeRegistersPluginAndMcp(t *testing.T) {
	root, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("TERSIO_HOME", t.TempDir())
	t.Setenv("TERSIO_SOURCE", root)
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	h, ok := hosts.Find("opencode")
	if !ok {
		t.Fatal("opencode host missing")
	}
	if code := Run([]string{"--host", "opencode", "--yes"}); code != 0 {
		t.Fatalf("install exit = %d", code)
	}
	if len(tree.Missing(h)) != 0 {
		t.Fatal("opencode tree missing after install")
	}
	if !mcpconfig.Present(h) {
		t.Fatal("opencode MCP entry missing after install")
	}
	raw, err := os.ReadFile(filepath.Join(h.AgentDir(), "opencode.json"))
	if err != nil {
		t.Fatal(err)
	}
	var data map[string]any
	if err := json.Unmarshal(raw, &data); err != nil {
		t.Fatal(err)
	}
	plugins, _ := data["plugins"].([]any)
	want := filepath.Join(h.AgentDir(), "plugins", "tersio")
	found := false
	for _, p := range plugins {
		if s, ok := p.(string); ok && s == want {
			found = true
		}
	}
	if !found {
		t.Fatalf("opencode plugins = %#v, want %q", plugins, want)
	}
	mcp, _ := data["mcp"].(map[string]any)
	if mcp["tersio"] == nil {
		t.Fatalf("opencode mcp entry missing: %#v", data)
	}
}
