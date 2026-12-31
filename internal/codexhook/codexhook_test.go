package codexhook

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// isolate points TERSIO_HOME and CODEX_HOME at fresh temp dirs.
func isolate(t *testing.T) (tersioHome, codexHome string) {
	t.Helper()
	tersioHome = t.TempDir()
	codexHome = t.TempDir()
	t.Setenv("TERSIO_HOME", tersioHome)
	t.Setenv("CODEX_HOME", codexHome)
	return tersioHome, codexHome
}

func writeSettings(t *testing.T, tersioHome string, body string) {
	t.Helper()
	if err := os.MkdirAll(tersioHome, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tersioHome, "settings.json"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func runCapture(t *testing.T, event, raw string) (string, int) {
	t.Helper()
	var buf bytes.Buffer
	code := runWithInput(event, []byte(raw), &buf)
	return buf.String(), code
}

func decodeOne(t *testing.T, out string) map[string]any {
	t.Helper()
	if strings.Count(strings.TrimSuffix(out, "\n"), "\n") != 0 {
		t.Fatalf("expected exactly one JSON line, got %q", out)
	}
	var decoded map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &decoded); err != nil {
		t.Fatalf("hook output is not JSON: %v (%q)", err, out)
	}
	return decoded
}

func readSessionFile(t *testing.T) map[string]map[string]any {
	t.Helper()
	raw, err := os.ReadFile(SessionFile())
	if err != nil {
		t.Fatalf("session file: %v", err)
	}
	var sessions map[string]map[string]any
	if err := json.Unmarshal(raw, &sessions); err != nil {
		t.Fatalf("session file is not JSON: %v", err)
	}
	return sessions
}

func TestCodexHookOutputShapes(t *testing.T) {
	if got := CodexHookOutput("", ""); got.Continue != true || got.HookSpecificOutput != nil || got.SystemMessage != "" {
		t.Fatalf("empty output = %+v", got)
	}
	if got := CodexHookOutput("  \n", "status"); got.HookSpecificOutput != nil {
		t.Fatalf("whitespace context must not set hookSpecificOutput: %+v", got)
	}
	got := CodexHookOutput("context", "status")
	if got.HookSpecificOutput == nil || got.HookSpecificOutput.HookEventName != "UserPromptSubmit" || got.HookSpecificOutput.AdditionalContext != "context" || got.SystemMessage != "status" {
		t.Fatalf("full output = %+v", got)
	}
	raw, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"continue":true`, `"hookSpecificOutput"`, `"hookEventName":"UserPromptSubmit"`, `"additionalContext":"context"`, `"systemMessage":"status"`} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("marshaled output %s missing %s", raw, want)
		}
	}
}

func TestCodexBlockOutputShapes(t *testing.T) {
	if got := CodexBlockOutput("msg", ""); got.Decision != "block" || got.Reason != "msg" {
		t.Fatalf("block without status = %+v", got)
	}
	if got := CodexBlockOutput("msg", "status"); got.Reason != "msg\n\nstatus" {
		t.Fatalf("block with status = %+v", got)
	}
}

func TestNormalizeMode(t *testing.T) {
	cases := []struct {
		name, value string
		ok          bool
		want        string
	}{
		{"caveman", "wenyan", true, "megacave-full"},
		{"caveman", "Wenyan-Lite", true, "megacave-lite"},
		{"caveman", "megacave", true, "megacave-full"},
		{"caveman", "bogus", false, ""},
		{"ponytail", "ultra", true, "ultra"},
		{"tokenfold", "on", true, "on"},
		{"tokenfold", "yes", false, ""},
		{"rtk", "on", true, "on"},
		{"rtk", "true", false, ""},
	}
	for _, tc := range cases {
		if got, ok := normalizeMode(tc.name, tc.value); ok != tc.ok || got != tc.want {
			t.Errorf("normalizeMode(%q, %q) = %q,%v want %q,%v", tc.name, tc.value, got, ok, tc.want, tc.ok)
		}
	}
	if got, ok := normalizeMode("rtk", true); !ok || got != "on" {
		t.Errorf("rtk bool true = %q,%v", got, ok)
	}
	if got, ok := normalizeMode("rtk", false); !ok || got != "off" {
		t.Errorf("rtk bool false = %q,%v", got, ok)
	}
}

func TestFormatStatus(t *testing.T) {
	if got := formatStatus("off", "off", "off", "off", "off", "off"); got != "🧩 OFF" {
		t.Fatalf("all-off status = %q", got)
	}
	want := "🧩 CUSTOM | 🪨 caveman:ULTRA | 🗜️ rtk:OFF | 🍃 tokenfold:OFF | 🧠 ponytail:OFF | 🕸️ codegraph:ON"
	if got := formatStatus("custom", "ultra", "off", "off", "off", "on"); got != want {
		t.Fatalf("status = %q\nwant %q", got, want)
	}
	if got := formatStatus("max", "ultra", "on", "ultra", "off", "on"); !strings.HasPrefix(got, "🧩 MAX |") {
		t.Fatalf("preset status = %q", got)
	}
}

func TestCodexSlashCommandLevels(t *testing.T) {
	isolate(t)
	if cmd := CodexSlashCommand("/caveman ultra", "s1"); cmd == nil || cmd.Patch["cavemanDefault"] != "ultra" || !strings.Contains(cmd.Message, "set to ultra") {
		t.Fatalf("/caveman ultra = %+v", cmd)
	}
	if cmd := CodexSlashCommand("/caveman WENYAN!", "s1"); cmd == nil || cmd.Patch["cavemanDefault"] != "megacave-full" {
		t.Fatalf("/caveman WENYAN! = %+v", cmd)
	}
	if cmd := CodexSlashCommand("/ponytail bogus", "s1"); cmd == nil || len(cmd.Patch) != 0 || !strings.Contains(cmd.Message, `unknown level "bogus"`) {
		t.Fatalf("/ponytail bogus = %+v", cmd)
	}
	if cmd := CodexSlashCommand("hello", "s1"); cmd != nil {
		t.Fatalf("plain prompt must not be a command: %+v", cmd)
	}
	if cmd := CodexSlashCommand("/unknown", "s1"); cmd != nil {
		t.Fatalf("/unknown must not match: %+v", cmd)
	}
	if cmd := CodexSlashCommand("/rtk on", "s1"); cmd == nil || len(cmd.Patch) != 0 || !strings.Contains(cmd.Message, "explanatory") {
		t.Fatalf("/rtk on = %+v", cmd)
	}
	if cmd := CodexSlashCommand("/tokenfold on", "s1"); cmd == nil || cmd.Patch["tokenfoldDefault"] != "on" {
		t.Fatalf("/tokenfold on = %+v", cmd)
	}
	if cmd := CodexSlashCommand("/codegraph off", "s1"); cmd == nil || cmd.Patch["codegraphDefault"] != "off" {
		t.Fatalf("/codegraph off = %+v", cmd)
	}
	if cmd := CodexSlashCommand("/tersio", "s1"); cmd == nil || len(cmd.Patch) != 0 || !strings.Contains(cmd.Message, "/combo") {
		t.Fatalf("/tersio = %+v", cmd)
	}
}

func TestCodexSlashCommandCombo(t *testing.T) {
	isolate(t)
	cmd := CodexSlashCommand("/combo off", "s1")
	if cmd == nil || cmd.Patch["comboDefault"] != "off" || cmd.Patch["cavemanDefault"] != "off" || cmd.Patch["rtkDefault"] != false || cmd.Patch["ponytailDefault"] != "off" {
		t.Fatalf("/combo off = %+v", cmd)
	}
	cmd = CodexSlashCommand("/combo lite", "s1")
	if cmd == nil || cmd.Patch["cavemanDefault"] != "lite" || cmd.Patch["rtkDefault"] != true || cmd.Patch["ponytailDefault"] != "lite" {
		t.Fatalf("/combo lite = %+v", cmd)
	}
	if cmd := CodexSlashCommand("/combo ultra", "s1"); cmd == nil || len(cmd.Patch) != 0 || !strings.Contains(cmd.Message, `unknown level "ultra"`) {
		t.Fatalf("/combo ultra = %+v", cmd)
	}
	if cmd := CodexSlashCommand("/combo help", "s1"); cmd == nil || len(cmd.Patch) != 0 || !strings.Contains(cmd.Message, "presets") {
		t.Fatalf("/combo help = %+v", cmd)
	}
	if cmd := CodexSlashCommand("/combo status", "s1"); cmd == nil || !strings.HasPrefix(cmd.Message, "Tersio Combo is custom") {
		t.Fatalf("/combo status with no settings = %+v", cmd)
	}
}

func TestCodexSlashCommandStatusReadsSettings(t *testing.T) {
	home, _ := isolate(t)
	writeSettings(t, home, `{"hosts":{"codex":{"cavemanDefault":"lite","rtkDefault":true,"ponytailDefault":"full","comboDefault":"balanced"}}}`)
	if cmd := CodexSlashCommand("/combo status", nil); cmd == nil || cmd.Message != "Tersio Combo is balanced (caveman=lite, rtk=on, ponytail=full). Use /combo off, lite, balanced, or max." {
		t.Fatalf("/combo status = %+v", cmd)
	}
	if cmd := CodexSlashCommand("/caveman status", nil); cmd == nil || cmd.Message != "Tersio caveman is lite. Use /caveman <level>." {
		t.Fatalf("/caveman status = %+v", cmd)
	}
	if cmd := CodexSlashCommand("/codegraph status", nil); cmd == nil || cmd.Message != "Tersio codegraph is on. Use /codegraph on or /codegraph off." {
		t.Fatalf("/codegraph status = %+v", cmd)
	}
}

func TestCodexStopPatch(t *testing.T) {
	if patch := CodexStopPatch("normal mode"); patch["cavemanDefault"] != "off" || patch["ponytailDefault"] != "off" {
		t.Fatalf("normal mode = %v", patch)
	}
	if patch := CodexStopPatch("Stop Caveman!"); patch["cavemanDefault"] != "off" || len(patch) != 1 {
		t.Fatalf("stop caveman = %v", patch)
	}
	if patch := CodexStopPatch("ponytail off"); patch["ponytailDefault"] != "off" {
		t.Fatalf("ponytail off = %v", patch)
	}
	if CodexStopPatch("add normal mode to the design") != nil {
		t.Fatal("a sentence containing a stop phrase must not patch")
	}
	if CodexStopPatch("normal mode now") != nil {
		t.Fatal("a stop phrase must be the whole message")
	}
}

func TestCodexManagedPrompt(t *testing.T) {
	body := "<!-- tersio-managed prompt: caveman -->\nbody\n<!-- tersio-args -->\n Ultra \n"
	if got := CodexManagedPrompt(body); got == nil || got.Command != "caveman" || got.Value != "ultra" {
		t.Fatalf("managed prompt = %+v", got)
	}
	placeholder := "<!-- tersio-managed prompt: combo -->\n<!-- tersio-args -->\n<level>\n"
	if got := CodexManagedPrompt(placeholder); got == nil || got.Command != "combo" || got.Value != "" {
		t.Fatalf("placeholder managed prompt = %+v", got)
	}
	if CodexManagedPrompt("no marker <!-- tersio-args --> x") != nil {
		t.Fatal("prompt without marker must not be managed")
	}
	if CodexManagedPrompt("<!-- tersio-managed prompt: caveman --> no args marker") != nil {
		t.Fatal("prompt without args marker must not be managed")
	}
}

func TestSessionPatchOverridesSettings(t *testing.T) {
	home, _ := isolate(t)
	writeSettings(t, home, `{"hosts":{"codex":{"cavemanDefault":"lite","ponytailDefault":"off"}},"rtkDefault":true}`)
	if !ApplyCodexModePatch("s1", map[string]any{"cavemanDefault": "ultra"}) {
		t.Fatal("patch must apply")
	}
	if got := CodexStatusLine("s1"); !strings.Contains(got, "caveman:ULTRA") || !strings.Contains(got, "rtk:ON") {
		t.Fatalf("session status = %q", got)
	}
	if got := CodexStatusLine("other"); !strings.Contains(got, "caveman:LITE") {
		t.Fatalf("other session must fall back to settings: %q", got)
	}
	if got := CodexStatusLine(nil); !strings.Contains(got, "caveman:LITE") {
		t.Fatalf("no session must fall back to settings: %q", got)
	}
	if ApplyCodexModePatch("", map[string]any{"cavemanDefault": "ultra"}) {
		t.Fatal("empty session id must not write")
	}
	if ApplyCodexModePatch("a/b c", map[string]any{"ponytailDefault": "full"}) != true {
		t.Fatal("sanitised patch must apply")
	}
	if _, ok := readSessionFile(t)["a-b-c"]; !ok {
		t.Fatalf("sanitised key missing in %v", readSessionFile(t))
	}
}

func TestReadCodegraphDefault(t *testing.T) {
	home, _ := isolate(t)
	if got := readCodegraphDefault(); got != "on" {
		t.Fatalf("missing settings must default on, got %q", got)
	}
	writeSettings(t, home, `{"codegraphDefault":"off"}`)
	if got := readCodegraphDefault(); got != "off" {
		t.Fatalf("flat off = %q", got)
	}
	writeSettings(t, home, `{"codegraphDefault":"off","hosts":{"codex":{"codegraphDefault":"on"}}}`)
	if got := readCodegraphDefault(); got != "on" {
		t.Fatalf("host on must win, got %q", got)
	}
	writeSettings(t, home, `{"codegraphDefault":"off","hosts":{"codex":{"codegraphDefault":"banana"}}}`)
	if got := readCodegraphDefault(); got != "off" {
		t.Fatalf("invalid host value must fall through to flat, got %q", got)
	}
}

func TestCodexModeContextOffByDefault(t *testing.T) {
	isolate(t)
	if got := CodexModeContext(nil); got != "" {
		t.Fatalf("no modes set must give empty context, got %q", got)
	}
}

func TestRunSlashCommandPersistsAndBlocks(t *testing.T) {
	home, _ := isolate(t)
	_ = home
	out, code := runCapture(t, "user-prompt-submit", `{"prompt":"/caveman ultra","session_id":"s1"}`)
	if code != 0 {
		t.Fatalf("exit = %d", code)
	}
	decoded := decodeOne(t, out)
	if decoded["decision"] != "block" {
		t.Fatalf("slash command must block, got %v", decoded)
	}
	reason, _ := decoded["reason"].(string)
	if !strings.Contains(reason, "Tersio caveman set to ultra") || !strings.Contains(reason, "caveman:ULTRA") {
		t.Fatalf("reason = %q", reason)
	}
	if sessions := readSessionFile(t); sessions["s1"]["cavemanDefault"] != "ultra" {
		t.Fatalf("session file = %v", sessions)
	}
}

func TestRunSlashStatusDoesNotPersist(t *testing.T) {
	isolate(t)
	out, code := runCapture(t, "user-prompt-submit", `{"prompt":"/combo status","session_id":"s1"}`)
	if code != 0 {
		t.Fatalf("exit = %d", code)
	}
	if decoded := decodeOne(t, out); decoded["decision"] != "block" {
		t.Fatalf("status command must block, got %v", decoded)
	}
	if _, err := os.Stat(SessionFile()); !os.IsNotExist(err) {
		t.Fatalf("empty patch must not create a session file (err=%v)", err)
	}
}

func TestRunManagedPrompt(t *testing.T) {
	isolate(t)
	body := "<!-- tersio-managed prompt: caveman -->\nbody\n<!-- tersio-args -->\nultra\n"
	payload, _ := json.Marshal(map[string]any{"prompt": body, "session_id": "s9"})
	out, code := runCapture(t, "user-prompt-submit", string(payload))
	if code != 0 {
		t.Fatalf("exit = %d", code)
	}
	if decoded := decodeOne(t, out); decoded["decision"] != "block" {
		t.Fatalf("managed prompt must block, got %v", decoded)
	}
	if sessions := readSessionFile(t); sessions["s9"]["cavemanDefault"] != "ultra" {
		t.Fatalf("session file = %v", sessions)
	}
}

func TestRunManagedTersioFallsBackToHookOutput(t *testing.T) {
	isolate(t)
	body := "<!-- tersio-managed prompt: tersio -->\nbody\n<!-- tersio-args -->\nhello\n"
	payload, _ := json.Marshal(map[string]any{"prompt": body, "session_id": "s9"})
	out, _ := runCapture(t, "user-prompt-submit", string(payload))
	if decoded := decodeOne(t, out); decoded["continue"] != true || decoded["decision"] != nil {
		t.Fatalf("tersio managed prompt must fall back to hook output, got %v", decoded)
	}
}

func TestRunNormalPrompt(t *testing.T) {
	home, _ := isolate(t)
	// codegraph defaults to "on", which alone keeps the line out of OFF.
	writeSettings(t, home, `{"codegraphDefault":"off"}`)
	out, code := runCapture(t, "user-prompt-submit", `{"prompt":"hello","cwd":"/tmp","session_id":"s1"}`)
	if code != 0 {
		t.Fatalf("exit = %d", code)
	}
	decoded := decodeOne(t, out)
	if decoded["continue"] != true || decoded["systemMessage"] != "🧩 OFF" {
		t.Fatalf("normal prompt = %v", decoded)
	}
	if _, present := decoded["hookSpecificOutput"]; present {
		t.Fatalf("no active modes must not set hookSpecificOutput: %v", decoded)
	}
}

func TestRunStopPatchApplies(t *testing.T) {
	isolate(t)
	if !ApplyCodexModePatch("s1", map[string]any{"cavemanDefault": "ultra", "ponytailDefault": "full"}) {
		t.Fatal("seed patch failed")
	}
	out, code := runCapture(t, "user-prompt-submit", `{"prompt":"normal mode","session_id":"s1"}`)
	if code != 0 || decodeOne(t, out)["continue"] != true {
		t.Fatalf("stop prompt must answer with hook output (code=%d out=%q)", code, out)
	}
	entry := readSessionFile(t)["s1"]
	if entry["cavemanDefault"] != "off" || entry["ponytailDefault"] != "off" {
		t.Fatalf("stop patch not applied: %v", entry)
	}
}

func TestRunOtherEventIgnoresPrompt(t *testing.T) {
	home, _ := isolate(t)
	writeSettings(t, home, `{"codegraphDefault":"off"}`)
	out, code := runCapture(t, "session-start", `{"prompt":"/caveman ultra","session_id":"s1"}`)
	if code != 0 {
		t.Fatalf("exit = %d", code)
	}
	if decoded := decodeOne(t, out); decoded["continue"] != true || decoded["systemMessage"] != "🧩 OFF" {
		t.Fatalf("other event = %v", decoded)
	}
	if _, err := os.Stat(SessionFile()); !os.IsNotExist(err) {
		t.Fatal("other events must not write session state")
	}
}

func TestRunBadPayloadsStillAnswer(t *testing.T) {
	isolate(t)
	for _, raw := range []string{"", "not json", "[]", "42", `{"prompt":123}`} {
		out, code := runCapture(t, "user-prompt-submit", raw)
		if code != 0 {
			t.Fatalf("payload %q exit = %d", raw, code)
		}
		if decoded := decodeOne(t, out); decoded["continue"] != true {
			t.Fatalf("payload %q = %v", raw, decoded)
		}
	}
}

func TestMaybeSyncCodegraph(t *testing.T) {
	home, _ := isolate(t)
	type call struct{ cmd, cwd string }
	var calls []call
	original := startDetachedSync
	startDetachedSync = func(cmd string, args []string, cwd string) {
		if len(args) == 2 && args[0] == "codegraph" && args[1] == "sync" {
			calls = append(calls, call{cmd, cwd})
		}
	}
	defer func() { startDetachedSync = original }()

	project := filepath.Join(t.TempDir(), "project")
	if err := os.MkdirAll(filepath.Join(project, ".codegraph"), 0o755); err != nil {
		t.Fatal(err)
	}
	// No map yet: no sync.
	MaybeSyncCodegraph(map[string]any{"cwd": project})
	if len(calls) != 0 {
		t.Fatalf("no db file must not sync: %v", calls)
	}
	if err := os.WriteFile(filepath.Join(project, ".codegraph", "codegraph.db"), []byte("map"), 0o600); err != nil {
		t.Fatal(err)
	}
	MaybeSyncCodegraph(map[string]any{"cwd": project})
	if len(calls) != 1 || calls[0].cmd != "tersio" || calls[0].cwd != project {
		t.Fatalf("mapped project must sync once: %v", calls)
	}
	// Codex switch off wins over a mapped project.
	writeSettings(t, home, `{"hosts":{"codex":{"codegraphDefault":"off"}}}`)
	MaybeSyncCodegraph(map[string]any{"cwd": project})
	if len(calls) != 1 {
		t.Fatalf("codegraph off must not sync: %v", calls)
	}
}

func TestRunSlashCommandDoesNotSync(t *testing.T) {
	home, _ := isolate(t)
	synced := false
	original := startDetachedSync
	startDetachedSync = func(string, []string, string) { synced = true }
	defer func() { startDetachedSync = original }()
	project := filepath.Join(t.TempDir(), "project")
	if err := os.MkdirAll(filepath.Join(project, ".codegraph"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(project, ".codegraph", "codegraph.db"), []byte("map"), 0o600); err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(map[string]any{"prompt": "/caveman lite", "cwd": project, "session_id": "s1"})
	out, _ := runCapture(t, "user-prompt-submit", string(payload))
	decodeOne(t, out)
	if synced {
		t.Fatal("a slash command returns before the sync")
	}
	_ = home
}
