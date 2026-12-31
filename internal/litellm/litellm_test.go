package litellm

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/KurutoDenzeru/tersio/internal/config"
)

func useTempHome(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("TERSIO_HOME", dir)
	return dir
}

// capture swaps os.Stdout for a pipe while fn runs, returning what it printed.
func capture(t *testing.T, fn func() int) (int, string) {
	t.Helper()
	old := os.Stdout
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe: %v", err)
	}
	os.Stdout = w
	code := fn()
	_ = w.Close()
	os.Stdout = old
	out, _ := readAll(r)
	return code, out
}

func readAll(r *os.File) (string, error) {
	var b strings.Builder
	buf := make([]byte, 4096)
	for {
		n, err := r.Read(buf)
		b.Write(buf[:n])
		if err != nil {
			return b.String(), nil
		}
	}
}

func TestValidateGatewayConfigValidTemplate(t *testing.T) {
	if problems := ValidateGatewayConfig(ConfigTemplate(8792), 8792); len(problems) != 0 {
		t.Fatalf("template should validate: %v", problems)
	}
}

func TestValidateGatewayConfigRejects(t *testing.T) {
	valid := ConfigTemplate(8792)
	cases := []struct {
		name   string
		text   string
		needle string
	}{
		{"missing guardrail", strings.Replace(valid, "guardrail: tokenfold", "guardrail: other", 1), "guardrail: tokenfold"},
		{"wrong api_base", strings.Replace(valid, "http://127.0.0.1:8792", "http://127.0.0.1:9999", 1), "api_base"},
		{"ccr_retrieval true", strings.Replace(valid, "ccr_retrieval: false", "ccr_retrieval: true", 1), "ccr_retrieval"},
		{"mode wrong", strings.Replace(valid, "mode: pre_call", "mode: post_call", 1), "mode"},
		{"default_on false", strings.Replace(valid, "default_on: true", "default_on: false", 1), "default_on"},
		{"unreachable_fallback wrong", strings.Replace(valid, "unreachable_fallback: fail_closed", "unreachable_fallback: fail_open", 1), "unreachable_fallback"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			problems := ValidateGatewayConfig(tc.text, 8792)
			if len(problems) == 0 {
				t.Fatalf("expected problems, got none")
			}
			joined := strings.Join(problems, "; ")
			if !strings.Contains(joined, tc.needle) {
				t.Fatalf("problems %q should mention %q", joined, tc.needle)
			}
		})
	}
}

func TestValidateGatewayConfigMissingGuardrailOnly(t *testing.T) {
	problems := ValidateGatewayConfig("model_list: []\n", 8792)
	if len(problems) != 1 {
		t.Fatalf("expected exactly the missing-guardrail problem, got %v", problems)
	}
}

func TestSettingsDefaults(t *testing.T) {
	home := useTempHome(t)
	settings := Settings()
	if settings.Enabled || settings.Port != DefaultGatewayPort || settings.CompressorPort != DefaultCompressorPort {
		t.Fatalf("unexpected defaults: %+v", settings)
	}
	if want := filepath.Join(home, "litellm", "config.yaml"); settings.ConfigFile != want {
		t.Fatalf("ConfigFile = %q, want %q", settings.ConfigFile, want)
	}
}

func TestSettingsFromStore(t *testing.T) {
	useTempHome(t)
	stored := config.Load()
	stored.Set("litellmGatewayEnabled", true, "")
	stored.Set("litellmGatewayPort", 4001, "")
	stored.Set("litellmCompressorPort", 8793, "")
	stored.Set("litellmGatewayConfig", "/tmp/custom.yaml", "")
	if err := stored.Save(); err != nil {
		t.Fatal(err)
	}
	settings := Settings()
	if !settings.Enabled || settings.Port != 4001 || settings.CompressorPort != 8793 || settings.ConfigFile != "/tmp/custom.yaml" {
		t.Fatalf("unexpected settings: %+v", settings)
	}
}

func TestPolicyRoundtripSharedAndHost(t *testing.T) {
	useTempHome(t)
	if code := Run([]string{"policy", "gateway"}); code != 0 {
		t.Fatalf("policy gateway: exit %d", code)
	}
	if got := readLitellmCompression(""); got != "gateway" {
		t.Fatalf("shared policy = %q, want gateway", got)
	}
	if code := Run([]string{"policy", "off", "--host", "omp"}); code != 0 {
		t.Fatalf("host policy: exit %d", code)
	}
	if got := readLitellmCompression("omp"); got != "off" {
		t.Fatalf("omp policy = %q, want off", got)
	}
	if got := readLitellmCompression(""); got != "gateway" {
		t.Fatalf("shared policy changed by host write: %q", got)
	}
	// The host override must live under hosts.omp, not the flat store.
	stored := config.Load()
	if stored["litellmCompression"] != "gateway" {
		t.Fatalf("flat litellmCompression = %v", stored["litellmCompression"])
	}
	if section := stored.HostSection("omp"); section == nil || section["litellmCompression"] != "off" {
		t.Fatalf("hosts.omp section = %v", section)
	}
}

func TestPolicyInvalid(t *testing.T) {
	useTempHome(t)
	if code := Run([]string{"policy", "sideways"}); code != 1 {
		t.Fatalf("invalid policy: exit %d, want 1", code)
	}
	if code := Run([]string{"policy"}); code != 1 {
		t.Fatalf("missing policy: exit %d, want 1", code)
	}
}

func TestRunUnknownVerbAndBadHost(t *testing.T) {
	useTempHome(t)
	if code := Run([]string{"frobnicate"}); code != 1 {
		t.Fatalf("unknown verb: exit %d, want 1", code)
	}
	if code := Run([]string{"policy", "local", "--host", "nope"}); code != 1 {
		t.Fatalf("bad --host: exit %d, want 1", code)
	}
}

func TestSetPortValidation(t *testing.T) {
	useTempHome(t)
	if code := Run([]string{"set", "litellmGatewayPort", "70000"}); code != 1 {
		t.Fatalf("out of range: exit %d, want 1", code)
	}
	if code := Run([]string{"set", "litellmGatewayPort", "abc"}); code != 1 {
		t.Fatalf("non-numeric: exit %d, want 1", code)
	}
	// 8792 is the default compressor port: collision must refuse.
	if code := Run([]string{"set", "litellmGatewayPort", "8792"}); code != 1 {
		t.Fatalf("collision: exit %d, want 1", code)
	}
	if code := Run([]string{"set", "litellmCompressorPort", "4000"}); code != 1 {
		t.Fatalf("reverse collision: exit %d, want 1", code)
	}
	if code := Run([]string{"set", "litellmGatewayPort", "4001"}); code != 0 {
		t.Fatalf("valid port: exit %d, want 0", code)
	}
	if Settings().Port != 4001 {
		t.Fatalf("port not persisted: %+v", Settings())
	}
	if code := Run([]string{"set", "bogusKey", "1"}); code != 1 {
		t.Fatalf("unknown key: exit %d, want 1", code)
	}
}

func TestSetGatewayConfigPath(t *testing.T) {
	useTempHome(t)
	if code := Run([]string{"set", "litellmGatewayConfig"}); code != 1 {
		t.Fatalf("missing path: exit %d, want 1", code)
	}
	if code := Run([]string{"set", "litellmGatewayConfig", "custom.yaml"}); code != 0 {
		t.Fatalf("set config: exit %d, want 0", code)
	}
	want, _ := filepath.Abs("custom.yaml")
	if Settings().ConfigFile != want {
		t.Fatalf("ConfigFile = %q, want resolved %q", Settings().ConfigFile, want)
	}
}

func TestInitWritesTemplateOnce(t *testing.T) {
	home := useTempHome(t)
	code, _ := capture(t, func() int { return Run([]string{"init"}) })
	if code != 0 {
		t.Fatalf("init: exit %d", code)
	}
	path := filepath.Join(home, "litellm", "config.yaml")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if problems := ValidateGatewayConfig(string(raw), DefaultCompressorPort); len(problems) != 0 {
		t.Fatalf("written template invalid: %v", problems)
	}
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %v, err %v; want 0600", info.Mode().Perm(), err)
	}
	// A second init must not clobber a hand-edited file.
	_ = os.WriteFile(path, []byte("# hand-edited\n"), 0o600)
	code, out := capture(t, func() int { return Run([]string{"init"}) })
	if code != 0 || !strings.Contains(out, "already exists") {
		t.Fatalf("second init: code %d, out %q", code, out)
	}
	raw, _ = os.ReadFile(path)
	if string(raw) != "# hand-edited\n" {
		t.Fatalf("second init overwrote the file: %q", raw)
	}
}

func TestStartGateRefusesUnderLocalPolicy(t *testing.T) {
	useTempHome(t)
	// Default policy is local: start/enable must refuse before touching processes.
	if code := Run([]string{"start"}); code != 1 {
		t.Fatalf("start under local: exit %d, want 1", code)
	}
	if code := Run([]string{"enable"}); code != 1 {
		t.Fatalf("enable under local: exit %d, want 1", code)
	}
	// Under gateway, enable passes the gate and then fails on the missing config.
	if code := Run([]string{"policy", "gateway"}); code != 0 {
		t.Fatalf("policy gateway: exit %d", code)
	}
	_, out := capture(t, func() int { return Run([]string{"enable"}) })
	if !strings.Contains(out, "no LiteLLM config") {
		t.Fatalf("enable without config should fail on config, got %q", out)
	}
}

func TestStatusAndDisableWithNothingRunning(t *testing.T) {
	useTempHome(t)
	code, out := capture(t, func() int { return Run(nil) })
	if code != 0 {
		t.Fatalf("status: exit %d", code)
	}
	if !strings.Contains(out, "LiteLLM compression policy: local") || !strings.Contains(out, "config missing") {
		t.Fatalf("unexpected status output: %q", out)
	}
	if code := Run([]string{"disable"}); code != 0 {
		t.Fatalf("disable with nothing running: exit %d", code)
	}
	if Settings().Enabled {
		t.Fatal("disable should leave enabled=false")
	}
}

func TestReadStateMissingAndCorrupt(t *testing.T) {
	home := useTempHome(t)
	if ReadState() != nil {
		t.Fatal("missing state file should read as nil")
	}
	if err := os.MkdirAll(Dir(), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(StateFile(), []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if ReadState() != nil {
		t.Fatal("corrupt state file should read as nil")
	}
	_ = home
}
