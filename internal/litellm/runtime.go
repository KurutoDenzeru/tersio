// Package litellm supervises the optional managed LiteLLM gateway: one
// proxy plus its own Tokenfold compressor, owned through a state file.
// Tersio never writes models.yml or the upstream keys; it validates the
// user's config and supervises what it started. This ports
// extensions/shared/litellm-runtime.ts.
package litellm

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode"

	"github.com/KurutoDenzeru/tersio/internal/config"
)

// ProxyPin is the pinned proxy release: the guardrail contract this
// integration is validated against.
const ProxyPin = "litellm[proxy]==1.112.3"

// DefaultGatewayPort and DefaultCompressorPort are the ports used when the
// settings store does not name one.
const (
	DefaultGatewayPort    = 4000
	DefaultCompressorPort = 8792
)

const (
	gatewayReadyPath    = "/health/liveliness"
	compressorReadyPath = "/readyz"
)

// GatewaySettings is the managed gateway's configuration, resolved from
// the shared settings store.
type GatewaySettings struct {
	Enabled        bool
	Port           int
	CompressorPort int
	ConfigFile     string
}

// Dir is the LiteLLM state directory under the Tersio home.
func Dir() string { return filepath.Join(config.Home(), "litellm") }

// StateFile is the state file recording the processes this store started.
func StateFile() string { return filepath.Join(Dir(), "service.json") }

func numericInt(value any) (int, bool) {
	switch v := value.(type) {
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) || math.Trunc(v) != v {
			return 0, false
		}
		return int(v), true
	case int:
		return v, true
	case int64:
		return int(v), true
	case json.Number:
		if n, err := v.Int64(); err == nil {
			return int(n), true
		}
		return 0, false
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) || math.Trunc(f) != f {
			return 0, false
		}
		return int(f), true
	}
	return 0, false
}

func portOf(value any, fallback int) int {
	if port, ok := numericInt(value); ok && port > 0 && port < 65536 {
		return port
	}
	return fallback
}

// Settings resolves the gateway settings, falling back to the defaults.
func Settings() GatewaySettings {
	stored := config.Load()
	out := GatewaySettings{
		Enabled:        stored.Bool("litellmGatewayEnabled", "", false),
		Port:           portOf(stored["litellmGatewayPort"], DefaultGatewayPort),
		CompressorPort: portOf(stored["litellmCompressorPort"], DefaultCompressorPort),
		ConfigFile:     filepath.Join(Dir(), "config.yaml"),
	}
	if raw, ok := stored["litellmGatewayConfig"].(string); ok {
		if trimmed := strings.TrimSpace(raw); trimmed != "" {
			out.ConfigFile = trimmed
		}
	}
	return out
}

// OwnedProcess is one process the stack started, identified by pid and port.
type OwnedProcess struct {
	PID  int `json:"pid"`
	Port int `json:"port"`
}

// GatewayState is the state file's shape.
type GatewayState struct {
	StartedAt  string       `json:"startedAt"`
	Config     string       `json:"config"`
	Gateway    OwnedProcess `json:"gateway"`
	Compressor OwnedProcess `json:"compressor"`
}

func ownedProcessFromAny(value any) (OwnedProcess, bool) {
	record, ok := value.(map[string]any)
	if !ok {
		return OwnedProcess{}, false
	}
	pid, okPID := numericInt(record["pid"])
	port, okPort := numericInt(record["port"])
	if !okPID || !okPort {
		return OwnedProcess{}, false
	}
	return OwnedProcess{PID: pid, Port: port}, true
}

// ReadState reads the state file. A missing or corrupt state file is nil:
// nothing was started by this store.
func ReadState() *GatewayState {
	raw, err := os.ReadFile(StateFile())
	if err != nil {
		return nil
	}
	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil || parsed == nil {
		return nil
	}
	gateway, okGateway := ownedProcessFromAny(parsed["gateway"])
	compressor, okCompressor := ownedProcessFromAny(parsed["compressor"])
	if !okGateway || !okCompressor {
		return nil
	}
	state := &GatewayState{Gateway: gateway, Compressor: compressor}
	if startedAt, ok := parsed["startedAt"].(string); ok {
		state.StartedAt = startedAt
	}
	if cfg, ok := parsed["config"].(string); ok {
		state.Config = cfg
	}
	return state
}

var (
	guardrailLineRe = regexp.MustCompile(`^\s*-?\s*guardrail:\s*["']?tokenfold["']?$`)
	dashLineRe      = regexp.MustCompile(`^\s*-\s`)
	topLevelRe      = regexp.MustCompile(`^\S`)
	commentRe       = regexp.MustCompile(`\s+#.*$`)
)

// guardrailBlock returns the entry whose `guardrail:` is `tokenfold`,
// joined back into text for the key checks.
func guardrailBlock(text string) (string, bool) {
	lines := strings.Split(text, "\n")
	for i, line := range lines {
		lines[i] = strings.TrimRightFunc(commentRe.ReplaceAllString(line, ""), unicode.IsSpace)
	}
	hit := -1
	for i, line := range lines {
		if guardrailLineRe.MatchString(line) {
			hit = i
			break
		}
	}
	if hit == -1 {
		return "", false
	}
	start := hit
	for start > 0 && !dashLineRe.MatchString(lines[start]) {
		start--
	}
	var block []string
	for i := start; i < len(lines); i++ {
		if i != start && (dashLineRe.MatchString(lines[i]) || topLevelRe.MatchString(lines[i])) {
			break
		}
		block = append(block, lines[i])
	}
	return strings.Join(block, "\n"), true
}

func configValue(block, key string) (string, bool) {
	re := regexp.MustCompile(`(?m)^\s*` + regexp.QuoteMeta(key) + `:\s*(.*?)\s*$`)
	match := re.FindStringSubmatch(block)
	if match == nil {
		return "", false
	}
	raw := match[1]
	if len(raw) > 0 && (raw[0] == '"' || raw[0] == '\'') {
		raw = raw[1:]
	}
	if len(raw) > 0 && (raw[len(raw)-1] == '"' || raw[len(raw)-1] == '\'') {
		raw = raw[:len(raw)-1]
	}
	return raw, true
}

// YAML booleans the validator must read as false; `False` and `no` are
// valid in a hand-edited file.
var (
	yamlFalse = map[string]bool{"false": true, "no": true, "off": true}
	yamlTrue  = map[string]bool{"true": true, "yes": true, "on": true}
)

// ValidateGatewayConfig reports the keys without which the guardrail is
// not the compressor this stack starts. Problems name the offending key,
// so a refusal is actionable without reading the code.
func ValidateGatewayConfig(text string, compressorPort int) []string {
	block, ok := guardrailBlock(text)
	if !ok {
		return []string{"guardrails: no entry with `guardrail: tokenfold`; the proxy would run without the compressor"}
	}
	problems := []string{}
	expectedBase := fmt.Sprintf("http://127.0.0.1:%d", compressorPort)
	if apiBase, found := configValue(block, "api_base"); !found {
		problems = append(problems, fmt.Sprintf("api_base: missing — set %s", expectedBase))
	} else if strings.TrimSuffix(apiBase, "/") != expectedBase {
		problems = append(problems, fmt.Sprintf("api_base: %s — expected %s, the compressor this stack starts", apiBase, expectedBase))
	}
	if ccr, found := configValue(block, "ccr_retrieval"); !found || !yamlFalse[strings.ToLower(ccr)] {
		shown := "missing"
		if found {
			shown = ccr
		}
		problems = append(problems, fmt.Sprintf("ccr_retrieval: %s — set false; retrieval injects a tool and extra inference inside the proxy", shown))
	}
	// A guardrail that is not pre_call never sees the request, and one that
	// is not default_on is never selected: both would leave the proxy
	// running with no compressor.
	if mode, found := configValue(block, "mode"); !found || mode != "pre_call" {
		shown := "missing"
		if found {
			shown = mode
		}
		problems = append(problems, fmt.Sprintf("mode: %s — set pre_call, the hook the compressor runs on", shown))
	}
	if defaultOn, found := configValue(block, "default_on"); !found || !yamlTrue[strings.ToLower(defaultOn)] {
		shown := "missing"
		if found {
			shown = defaultOn
		}
		problems = append(problems, fmt.Sprintf("default_on: %s — set true, or the guardrail is never selected", shown))
	}
	if fallback, found := configValue(block, "unreachable_fallback"); found && fallback != "fail_closed" {
		problems = append(problems, fmt.Sprintf("unreachable_fallback: %s — set fail_closed so a dead compressor never forwards uncompressed", fallback))
	}
	return problems
}

// ConfigTemplate is the gateway config written by `tersio litellm init`.
func ConfigTemplate(compressorPort int) string {
	return fmt.Sprintf(`# Tersio validates this file and starts the processes; you own the upstream model and its key.
model_list:
  - model_name: coding-gw
    litellm_params:
      model: openai/gpt-5
      api_key: os.environ/OPENAI_API_KEY

guardrails:
  - guardrail_name: tokenfold-compression
    litellm_params:
      guardrail: tokenfold
      mode: pre_call
      api_base: http://127.0.0.1:%d
      default_on: true
      ccr_retrieval: false
      unreachable_fallback: fail_closed
      timeout: 30

general_settings:
  master_key: os.environ/LITELLM_MASTER_KEY

litellm_settings:
  num_retries: 0
router_settings:
  num_retries: 0
  allowed_fails: 0
  fallbacks: []
`, compressorPort)
}

func probeURL(url string, budget time.Duration) bool {
	client := &http.Client{Timeout: budget}
	resp, err := client.Get(url)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)
	return resp.StatusCode >= 200 && resp.StatusCode < 300
}

func portFree(port int) bool {
	listener, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return false
	}
	_ = listener.Close()
	return true
}

func waitForHTTP(url string, childPID int, budget time.Duration) bool {
	if childPID <= 0 {
		return false
	}
	deadline := time.Now().Add(budget)
	for time.Now().Before(deadline) {
		if !alive(childPID) {
			return false
		}
		if probeURL(url, 500*time.Millisecond) {
			return true
		}
		time.Sleep(200 * time.Millisecond)
	}
	return false
}

func alive(pid int) bool {
	if pid <= 0 {
		return false
	}
	if runtime.GOOS == "windows" {
		// os.FindProcess always succeeds on Windows; ask tasklist instead.
		out, err := exec.Command("tasklist", "/FI", fmt.Sprintf("PID eq %d", pid), "/NH", "/FO", "CSV").Output()
		return err == nil && strings.Contains(string(out), fmt.Sprintf(`"%d"`, pid))
	}
	proc, err := os.FindProcess(pid)
	if err != nil {
		return false
	}
	return proc.Signal(syscall.Signal(0)) == nil
}

// ArgvIs reports whether a command line carries `--port <port>` and the
// tool it must be. A recycled pid whose unrelated command happens to
// mention the port is not ours to signal.
func ArgvIs(argv string, port int, tool string) bool {
	if argv == "" {
		return false
	}
	re := regexp.MustCompile(fmt.Sprintf(`(^|\s)--port[ =]%d(\s|$)`, port))
	if !re.MatchString(argv) {
		return false
	}
	return strings.Contains(strings.ToLower(argv), strings.ToLower(tool))
}

func argvIs(argv string, port int, tool string) bool { return ArgvIs(argv, port, tool) }

func processArgv(pid int) (string, bool) {
	// Windows has no `ps` executable (PowerShell aliases it), so the
	// command line comes from the process provider instead; the same
	// argv test then decides ownership on every platform.
	if runtime.GOOS == "windows" {
		cmd := exec.Command("powershell", "-NoProfile", "-NonInteractive", "-Command",
			fmt.Sprintf(`(Get-CimInstance Win32_Process -Filter "ProcessId=%d").CommandLine`, pid))
		out, err := cmd.Output()
		if err != nil {
			return "", false
		}
		trimmed := strings.TrimSpace(string(out))
		if trimmed == "" {
			return "", false
		}
		return trimmed, true
	}
	out, err := exec.Command("ps", "-o", "command=", "-p", strconv.Itoa(pid)).Output()
	if err != nil {
		return "", false
	}
	trimmed := strings.TrimSpace(string(out))
	if trimmed == "" {
		return "", false
	}
	return trimmed, true
}

var toolOf = map[string]string{"gateway": "litellm", "compressor": "tokenfold"}

func ownedNow(kind string, owned OwnedProcess) bool {
	argv, ok := processArgv(owned.PID)
	return ok && alive(owned.PID) && argvIs(argv, owned.Port, toolOf[kind])
}

func compressorEnv() []string {
	overrides := map[string]string{
		"TOKENFOLD_SKIP_UPSTREAM_CHECK":  "1",
		"TOKENFOLD_TELEMETRY":            "off",
		"TOKENFOLD_BEACON":               "off",
		"DO_NOT_TRACK":                   "1",
		"TOKENFOLD_COMPRESSION_CACHE_MB": "16",
	}
	var env []string
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		if strings.HasPrefix(key, "TOKENFOLD_") || strings.Contains(key, "_TARGET_") {
			continue
		}
		if _, overridden := overrides[key]; overridden {
			continue
		}
		env = append(env, entry)
	}
	for key, value := range overrides {
		env = append(env, key+"="+value)
	}
	return env
}

// ResolveTokenfoldBinary finds the Tokenfold binary: $TERSIO_TOKENFOLD_BIN
// when set (and a file), else the newest bundle under the Tersio home,
// else PATH. It returns "" when none is found.
func ResolveTokenfoldBinary() string {
	if pinned := strings.TrimSpace(os.Getenv("TERSIO_TOKENFOLD_BIN")); pinned != "" {
		if info, err := os.Stat(pinned); err == nil && !info.IsDir() {
			return pinned
		}
		return ""
	}
	bundles := filepath.Join(config.Home(), "tokenfold", "bundles")
	if entries, err := os.ReadDir(bundles); err == nil {
		var names []string
		for _, entry := range entries {
			names = append(names, entry.Name())
		}
		sort.Strings(names)
		name := "tokenfold"
		if runtime.GOOS == "windows" {
			name = "tokenfold.exe"
		}
		for i := len(names) - 1; i >= 0; i-- {
			bin := filepath.Join(bundles, names[i], name)
			if info, err := os.Stat(bin); err == nil && !info.IsDir() {
				return bin
			}
		}
	}
	name := "tokenfold"
	if runtime.GOOS == "windows" {
		name = "tokenfold.exe"
	}
	if path, err := exec.LookPath(name); err == nil {
		return path
	}
	return ""
}

type detached struct {
	pid int
	log string
	err string
}

// detach starts a child detached from this process, writing its output to
// <dir>/<logName>.log, and reaps it in the background so a dead child does
// not linger as a zombie while its pid is still being polled.
func detach(command string, args []string, env []string, logName string) detached {
	logFile := filepath.Join(Dir(), logName+".log")
	if err := os.MkdirAll(Dir(), 0o755); err != nil {
		return detached{log: logFile, err: err.Error()}
	}
	file, err := os.OpenFile(logFile, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
	if err != nil {
		return detached{log: logFile, err: err.Error()}
	}
	cmd := exec.Command(command, args...)
	cmd.Stdout = file
	cmd.Stderr = file
	cmd.Env = env
	if err := cmd.Start(); err != nil {
		_ = file.Close()
		return detached{log: logFile, err: err.Error()}
	}
	go func() { _ = cmd.Wait() }()
	_ = file.Close()
	return detached{pid: cmd.Process.Pid, log: logFile}
}

// logTail returns the last lines a child wrote, for a failure that would
// otherwise be silent.
func logTail(file string) string {
	raw, err := os.ReadFile(file)
	if err != nil {
		return ""
	}
	text := strings.TrimSpace(string(raw))
	if text == "" {
		return ""
	}
	lines := strings.Split(text, "\n")
	if len(lines) > 3 {
		lines = lines[len(lines)-3:]
	}
	joined := strings.Join(lines, " | ")
	if runes := []rune(joined); len(runes) > 400 {
		joined = string(runes[len(runes)-400:])
	}
	return "; it said: " + joined
}

func writeState(state GatewayState) error {
	if err := os.MkdirAll(Dir(), 0o755); err != nil {
		return err
	}
	body, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(StateFile(), append(body, '\n'), 0o600); err != nil {
		return err
	}
	// An existing file keeps its mode, so apply it explicitly.
	_ = os.Chmod(StateFile(), 0o600)
	return nil
}

func terminate(pid int) {
	if runtime.GOOS == "windows" {
		if proc, err := os.FindProcess(pid); err == nil {
			_ = proc.Kill()
		}
		return
	}
	proc, err := os.FindProcess(pid)
	if err != nil {
		return
	}
	if err := proc.Signal(syscall.SIGTERM); err != nil {
		return
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if !alive(pid) {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	_ = proc.Kill()
}

func lockToken() string {
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err == nil {
		return hex.EncodeToString(buf[:])
	}
	return strconv.FormatInt(time.Now().UnixNano(), 36)
}

func writeExclusive(file, content string) error {
	f, err := os.OpenFile(file, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.WriteString(content)
	return err
}

// acquireStackLock takes the stack lock, returning a release function on
// success, locked=true when a live owner has it, or a failure string when
// the lock cannot be published. One start or stop at a time, across
// processes: two overlapping starts both pass the port checks, and the
// loser's children then hold the ports with no state file that could ever
// stop them.
func acquireStackLock() (func(), bool, string) {
	file := filepath.Join(Dir(), "stack.lock")
	take := func() (func(), bool, string) {
		// The lock must never be visible without its owner: writing the
		// pid beside the lock and linking publishes the complete file in
		// one atomic step and fails when one exists. A unique staged
		// name means a SIGKILL between write and link cannot wedge a
		// later run on a fixed name.
		staged := fmt.Sprintf("%s.%d.%s.staged", file, os.Getpid(), lockToken())
		if err := writeExclusive(staged, strconv.Itoa(os.Getpid())); err != nil {
			return nil, false, fmt.Sprintf("cannot stage the stack lock in %s (%v)", Dir(), err)
		}
		linkErr := os.Link(staged, file)
		_ = os.Remove(staged)
		if linkErr != nil {
			if errors.Is(linkErr, os.ErrExist) {
				return nil, true, ""
			}
			// No atomic publish means no exclusive lock: fail closed
			// instead of creating it ownerless.
			return nil, false, fmt.Sprintf("this filesystem cannot publish the stack lock atomically (%v)", linkErr)
		}
		return func() { _ = os.Remove(file) }, false, ""
	}
	if err := os.MkdirAll(Dir(), 0o755); err != nil {
		return nil, false, fmt.Sprintf("cannot create the LiteLLM state directory %s (%v)", Dir(), err)
	}
	release, locked, failed := take()
	if release != nil || failed != "" {
		return release, locked, failed
	}
	// A crashed start leaves the file behind, so only a live holder keeps it.
	rawBytes, err := os.ReadFile(file)
	if err != nil {
		return nil, true, ""
	}
	raw := strings.TrimSpace(string(rawBytes))
	if holder, err := strconv.Atoi(raw); err == nil && holder > 0 && stillHolding(holder) {
		return nil, true, ""
	}
	// Reclaim without unlinking a lock a new owner just wrote: move
	// whatever is there aside, prove it is still the dead owner's file,
	// and only then drop it. A rename is atomic, so no other contender
	// can slip its own lock in between the check and the removal.
	aside := fmt.Sprintf("%s.%d.stale", file, os.Getpid())
	if err := os.Rename(file, aside); err != nil {
		// Gone already: the next attempt takes the slot.
		return take()
	}
	capturedBytes, _ := os.ReadFile(aside)
	captured := strings.TrimSpace(string(capturedBytes))
	_ = os.Remove(aside)
	// Compare against what was read, not the parsed number: an empty or
	// non-numeric file has no owner to keep busy, and comparing with '0'
	// would restore it and block every later run.
	if captured != raw {
		// A new owner wrote between the read and the rename: give the
		// lock back if the slot is free.
		_ = writeExclusive(file, captured)
		return nil, true, ""
	}
	return take()
}

// stillHolding reports whether the lock holder is still a `tersio
// litellm` process. A pid alone cannot prove the lock is live: a crashed
// CLI's pid gets reused, and then every start and stop would refuse for
// the life of that unrelated process.
func stillHolding(pid int) bool {
	if !alive(pid) {
		return false
	}
	argv, ok := processArgv(pid)
	// A platform that cannot report a command line cannot prove the
	// holder is gone; refuse instead of risking two starts at once.
	if !ok {
		return true
	}
	// Only the verb: `enable` and `disable` take the same lock through
	// StartStack/StopStack, so requiring `start|stop` here would read
	// their live lock as stale and let two runs proceed.
	return regexp.MustCompile(`(^|\s)litellm(\s|$)`).MatchString(argv)
}

// StartStack starts the compressor and the proxy, unless an owned stack
// is already running.
func StartStack() (bool, string) {
	release, locked, failed := acquireStackLock()
	if locked {
		return false, "another tersio litellm start or stop is running"
	}
	if failed != "" {
		return false, failed
	}
	defer release()
	return startStackLocked()
}

func startStackLocked() (bool, string) {
	settings := Settings()
	if _, err := os.Stat(settings.ConfigFile); err != nil {
		return false, fmt.Sprintf("no LiteLLM config at %s; write one with: tersio litellm init", settings.ConfigFile)
	}
	raw, err := os.ReadFile(settings.ConfigFile)
	if err != nil {
		return false, err.Error()
	}
	if problems := ValidateGatewayConfig(string(raw), settings.CompressorPort); len(problems) > 0 {
		return false, strings.Join(problems, "; ")
	}
	if existing := ReadState(); existing != nil && ownedNow("gateway", existing.Gateway) && ownedNow("compressor", existing.Compressor) {
		return true, fmt.Sprintf("already running (gateway pid %d, compressor pid %d)", existing.Gateway.PID, existing.Compressor.PID)
	}
	if !portFree(settings.Port) {
		return false, fmt.Sprintf("port %d is already in use; stop the process that holds it, or move the gateway: tersio litellm set litellmGatewayPort <port>", settings.Port)
	}
	if !portFree(settings.CompressorPort) {
		return false, fmt.Sprintf("port %d is already in use; stop the process that holds it, or move the compressor: tersio litellm set litellmCompressorPort <port>", settings.CompressorPort)
	}
	tokenfold := ResolveTokenfoldBinary()
	if tokenfold == "" {
		return false, "Tokenfold binary not found on PATH; the guardrail would have no compressor"
	}
	compressor := detach(tokenfold,
		[]string{"proxy", "--no-telemetry", "--host", "127.0.0.1", "--port", strconv.Itoa(settings.CompressorPort), "--mode", "cache"},
		compressorEnv(), "compressor")
	if !waitForHTTP(fmt.Sprintf("http://127.0.0.1:%d%s", settings.CompressorPort, compressorReadyPath), compressor.pid, 15*time.Second) {
		if compressor.pid != 0 {
			terminate(compressor.pid)
		}
		detail := fmt.Sprintf("the compressor did not answer on 127.0.0.1:%d", settings.CompressorPort)
		if compressor.err != "" {
			detail += fmt.Sprintf(" (%s)", compressor.err)
		}
		return false, detail + logTail(compressor.log)
	}
	// `uv tool run` keeps the proxy out of the Tokenfold env, whose
	// LiteLLM is the SDK and cannot boot a proxy.
	gateway := detach("uv",
		[]string{"tool", "run", "--from", ProxyPin, "litellm", "--config", settings.ConfigFile, "--host", "127.0.0.1", "--port", strconv.Itoa(settings.Port)},
		os.Environ(), "proxy")
	if !waitForHTTP(fmt.Sprintf("http://127.0.0.1:%d%s", settings.Port, gatewayReadyPath), gateway.pid, 60*time.Second) {
		if gateway.pid != 0 {
			terminate(gateway.pid)
		}
		if compressor.pid != 0 {
			terminate(compressor.pid)
		}
		detail := fmt.Sprintf("the LiteLLM proxy did not answer on 127.0.0.1:%d", settings.Port)
		if gateway.err != "" {
			detail += fmt.Sprintf(" (%s)", gateway.err)
		} else {
			detail += " (first run installs it; try again)"
		}
		return false, detail + logTail(gateway.log)
	}
	// Without the state file nothing can ever stop these two, so a failed
	// write rolls them back.
	if err := writeState(GatewayState{
		StartedAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Config:     settings.ConfigFile,
		Gateway:    OwnedProcess{PID: gateway.pid, Port: settings.Port},
		Compressor: OwnedProcess{PID: compressor.pid, Port: settings.CompressorPort},
	}); err != nil {
		if gateway.pid != 0 {
			terminate(gateway.pid)
		}
		if compressor.pid != 0 {
			terminate(compressor.pid)
		}
		return false, fmt.Sprintf("both services stopped: the state file was not written (%v)", err)
	}
	return true, fmt.Sprintf("gateway on 127.0.0.1:%d, compressor on 127.0.0.1:%d", settings.Port, settings.CompressorPort)
}

// StopStack stops the recorded processes, proving ownership first.
func StopStack() (bool, string) {
	release, locked, failed := acquireStackLock()
	if locked {
		return false, "another tersio litellm start or stop is running"
	}
	if failed != "" {
		return false, failed
	}
	defer release()
	return stopStackLocked()
}

func stopStackLocked() (bool, string) {
	state := ReadState()
	if state == nil {
		return true, "no managed gateway is recorded; nothing to stop"
	}
	var refused, handled []string
	// The gateway goes first: it is the one holding the guardrail
	// connection open.
	for _, entry := range []struct {
		name  string
		owned OwnedProcess
	}{{"gateway", state.Gateway}, {"compressor", state.Compressor}} {
		// A pid that is gone has no ownership left to prove: a crashed
		// or SIGKILLed process is already stopped.
		if !alive(entry.owned.PID) {
			handled = append(handled, fmt.Sprintf("%s pid %d already gone", entry.name, entry.owned.PID))
			continue
		}
		argv, ok := processArgv(entry.owned.PID)
		if !ok || !argvIs(argv, entry.owned.Port, toolOf[entry.name]) {
			refused = append(refused, fmt.Sprintf("%s pid %d is not the process recorded on port %d", entry.name, entry.owned.PID, entry.owned.Port))
			continue
		}
		terminate(entry.owned.PID)
		handled = append(handled, fmt.Sprintf("%s pid %d stopped", entry.name, entry.owned.PID))
	}
	if len(refused) > 0 {
		return false, fmt.Sprintf("%s; state kept in %s", strings.Join(refused, "; "), StateFile())
	}
	_ = os.Remove(StateFile())
	return true, strings.Join(handled, ", ")
}

// Status is the gateway probe result: the recorded state, if any, and
// whether each half answers.
type Status struct {
	State        *GatewayState
	GatewayUp    bool
	CompressorUp bool
}

// GatewayStatus probes both halves, using the recorded ports when a state
// file is present and the settings ports otherwise.
func GatewayStatus() Status {
	settings := Settings()
	state := ReadState()
	gatewayPort := settings.Port
	if state != nil {
		gatewayPort = state.Gateway.Port
	}
	compressorPort := settings.CompressorPort
	if state != nil {
		compressorPort = state.Compressor.Port
	}
	type result struct {
		up bool
	}
	gatewayCh := make(chan bool, 1)
	compressorCh := make(chan bool, 1)
	go func() {
		gatewayCh <- probeURL(fmt.Sprintf("http://127.0.0.1:%d%s", gatewayPort, gatewayReadyPath), 700*time.Millisecond)
	}()
	go func() {
		compressorCh <- probeURL(fmt.Sprintf("http://127.0.0.1:%d%s", compressorPort, compressorReadyPath), 700*time.Millisecond)
	}()
	return Status{State: state, GatewayUp: <-gatewayCh, CompressorUp: <-compressorCh}
}
