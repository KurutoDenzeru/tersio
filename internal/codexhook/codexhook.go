// Package codexhook ports the TS `tersio codex-hook` command: Codex invokes it
// on every prompt submit, it applies any mode command the prompt carries, then
// prints exactly one JSON line and always exits 0.
//
// The mode logic mirrors extensions/shared/codex-plugin.ts. Per-session mode
// patches live in codex-session-modes.json under the Tersio home
// ($TERSIO_HOME, else ~/.tersio) — the same place the TS codexSessionFile()
// wrote — while host defaults come from the shared settings store via
// internal/config, scoped to hosts.codex. CodexHome mirrors codex-state.ts
// through internal/hosts, which honours $CODEX_HOME.
//
// Install-time surfaces from the TS module (prompt-file generation,
// codexHookCommand, ensureCodexUserHook and friends) are intentionally not
// ported here: they belong to install, not the hook runtime. Caveman and
// ponytail rule bodies are read from the source tree when it is reachable
// from the working directory or the executable; when it is not, the TS
// fallback messages are emitted instead of failing the hook.
package codexhook

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/KurutoDenzeru/tersio/internal/config"
	"github.com/KurutoDenzeru/tersio/internal/hosts"
)

// HookEventUserPromptSubmit is the only event that reads a prompt; every
// other event just reports the current mode context.
const HookEventUserPromptSubmit = "user-prompt-submit"

// CodexHome is where Codex keeps its user state: $CODEX_HOME, else ~/.codex.
// It mirrors codex-state.ts's codexHome through the hosts registry.
func CodexHome() string {
	if host, ok := hosts.Find("codex"); ok && host.AgentDir != nil {
		return host.AgentDir()
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ".codex"
	}
	return filepath.Join(home, ".codex")
}

// PayloadOf parses hook stdin into a JSON object. Empty, invalid, or
// non-object input becomes an empty payload, never an error.
func PayloadOf(raw string) map[string]any {
	if strings.TrimSpace(raw) == "" {
		return map[string]any{}
	}
	var parsed any
	if err := json.Unmarshal([]byte(raw), &parsed); err != nil {
		return map[string]any{}
	}
	if payload, ok := parsed.(map[string]any); ok {
		return payload
	}
	return map[string]any{}
}

// Run reads all of stdin and answers the hook. It always returns 0: a hook
// failure must never break the prompt.
func Run(event string) int {
	raw, _ := io.ReadAll(os.Stdin)
	return runWithInput(event, raw, os.Stdout)
}

// runWithInput is Run with stdin and stdout injected, so tests can drive the
// hook with a string payload. A panic anywhere still yields one JSON line.
func runWithInput(event string, raw []byte, w io.Writer) (code int) {
	wrote := false
	defer func() {
		if recover() != nil && !wrote {
			emit(w, CodexHookOutput("", ""))
		}
	}()
	payload := PayloadOf(string(raw))
	if event == HookEventUserPromptSubmit {
		prompt, ok := payload["prompt"]
		if !ok {
			prompt = ""
		}
		sessionID := payload["session_id"]
		// A picked /prompts:* entry arrives as its whole body, so it
		// answers here instead of at the model.
		managed := CodexManagedPrompt(prompt)
		var command *SlashCommand
		if managed != nil && managed.Command != "tersio" {
			command = CodexSlashCommand("/"+managed.Command+" "+managed.Value, sessionID)
		} else {
			command = CodexSlashCommand(prompt, sessionID)
		}
		if command != nil {
			if len(command.Patch) > 0 {
				ApplyCodexModePatch(sessionID, command.Patch)
			}
			// Codex Desktop has no plugin status bar, so the status
			// line rides the hook result.
			emit(w, CodexBlockOutput(command.Message, CodexStatusLine(sessionID)))
			wrote = true
			return 0
		}
		if patch := CodexStopPatch(prompt); patch != nil {
			ApplyCodexModePatch(sessionID, patch)
		}
		MaybeSyncCodegraph(payload)
		emit(w, CodexHookOutput(CodexModeContext(sessionID), CodexStatusLine(sessionID)))
		wrote = true
		return 0
	}
	emit(w, CodexHookOutput(CodexModeContext(nil), CodexStatusLine(nil)))
	wrote = true
	return 0
}

// emit writes one JSON line, without HTML escaping so the output matches
// JSON.stringify byte for byte apart from key order.
func emit(w io.Writer, value any) {
	var buf bytes.Buffer
	encoder := json.NewEncoder(&buf)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(value)
	_, _ = w.Write(buf.Bytes())
}

// MaybeSyncCodegraph keeps an existing CodeGraph map fresh on a prompt
// submit: only when the codex codegraphDefault is "on" and
// <cwd>/.codegraph/codegraph.db already exists. The sync runs detached and
// every failure is swallowed — a stale map is never a broken prompt, and a
// project without a map never gets one from here.
func MaybeSyncCodegraph(payload map[string]any) {
	defer func() { _ = recover() }()
	if readCodegraphDefault() != "on" {
		return
	}
	cwd := ""
	if value, ok := payload["cwd"].(string); ok && strings.TrimSpace(value) != "" {
		cwd = value
	} else if dir, err := os.Getwd(); err == nil {
		cwd = dir
	}
	if cwd == "" {
		return
	}
	if _, err := os.Stat(filepath.Join(cwd, ".codegraph", "codegraph.db")); err != nil {
		return
	}
	cmd, args := shimCommand("tersio", []string{"codegraph", "sync"})
	startDetachedSync(cmd, args, cwd)
}

// startDetachedSync launches the sync without waiting for it. It is a var so
// tests can record invocations instead of spawning a real tersio.
var startDetachedSync = func(cmd string, args []string, cwd string) {
	child := exec.Command(cmd, args...)
	child.Dir = cwd
	// Nil streams connect to the null device, so the sync never writes
	// into the hook's stdout.
	_ = child.Start()
}

// shimCommand mirrors the TS shim: on Windows a .cmd/.bat tersio must go
// through cmd.exe; elsewhere the command runs directly.
func shimCommand(cmd string, args []string) (string, []string) {
	if runtime.GOOS != "windows" {
		return cmd, args
	}
	if strings.HasSuffix(strings.ToLower(cmd), ".cmd") || strings.HasSuffix(strings.ToLower(cmd), ".bat") || hasCmdShim(cmd) {
		shell := os.Getenv("ComSpec")
		if shell == "" {
			shell = "cmd.exe"
		}
		return shell, append([]string{"/d", "/s", "/c", cmd}, args...)
	}
	return cmd, args
}

func hasCmdShim(cmd string) bool {
	if strings.ContainsAny(cmd, `/\`) {
		return false
	}
	for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
		if dir == "" {
			continue
		}
		for _, ext := range []string{".cmd", ".bat"} {
			if _, err := os.Stat(filepath.Join(dir, cmd+ext)); err == nil {
				return true
			}
		}
	}
	return false
}

// readCodegraphDefault mirrors readChoice('codegraphDefault', ['on', 'off'],
// 'on', 'codex'): the hosts.codex value wins when valid, then the shared
// value when valid, then "on". Unlike config.Settings.Get it falls through
// an invalid host value to the shared one.
func readCodegraphDefault() string {
	settings := config.Load()
	if section := settings.HostSection("codex"); section != nil {
		if value, ok := section["codegraphDefault"].(string); ok && (value == "on" || value == "off") {
			return value
		}
	}
	if value, ok := settings["codegraphDefault"].(string); ok && (value == "on" || value == "off") {
		return value
	}
	return "on"
}
