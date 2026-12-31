package litellm

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/KurutoDenzeru/tersio/internal/config"
	"github.com/KurutoDenzeru/tersio/internal/hosts"
)

// CompressionModes are the values `tersio litellm policy` accepts: who
// compresses a litellm-provider request.
var CompressionModes = []string{"local", "gateway", "off"}

// GatewaySettingKeys are the keys `tersio litellm set` may write.
var GatewaySettingKeys = []string{"litellmGatewayPort", "litellmCompressorPort", "litellmGatewayConfig"}

// usage is the help text printed after a malformed invocation.
var usage = fmt.Sprintf(`Usage: tersio litellm [status | policy local|gateway|off] [--host <host>]
       tersio litellm init | enable | disable | start | stop [--force]
       tersio litellm set litellmGatewayPort|litellmCompressorPort|litellmGatewayConfig <value>

  policy local    the session compressor owns litellm models (default; today's behaviour)
  policy gateway  the LiteLLM guardrail owns them; the session compressor skips them
  policy off      nobody compresses them
  --host <host>   scope to one host; without it, the shared default rules
  enable          validate %s config, start the compressor and the proxy
  disable         stop both; refuses while a gateway stack answers under the gateway policy unless --force`, ProxyPin)

// fail prints a [fail] line; callers return 1.
func fail(detail string) {
	fmt.Println("[fail] " + detail)
}

// parseHostArg extracts --host (either `--host <host>` or `--host=<host>`),
// validating it against the hosts registry. A bare trailing --host with no
// value is ignored, matching the TS parseHostArg.
func parseHostArg(argv []string) (string, error) {
	var raw string
	found := false
	for i, arg := range argv {
		if arg == "--host" {
			if i+1 < len(argv) {
				raw, found = argv[i+1], true
			}
			break
		}
		if strings.HasPrefix(arg, "--host=") {
			raw, found = strings.TrimPrefix(arg, "--host="), true
			break
		}
	}
	if !found {
		return "", nil
	}
	value := strings.ToLower(strings.TrimSpace(raw))
	if _, ok := hosts.Find(value); !ok {
		var ids []string
		for _, h := range hosts.All {
			ids = append(ids, h.ID)
		}
		return "", fmt.Errorf("Invalid --host: %s. Valid: %s", raw, strings.Join(ids, ", "))
	}
	return value, nil
}

// positional drops flags and the --host value, leaving the verb and its
// arguments in order.
func positional(argv []string) []string {
	var out []string
	for i := 0; i < len(argv); i++ {
		if argv[i] == "--host" {
			i++
			continue
		}
		if strings.HasPrefix(argv[i], "-") {
			continue
		}
		out = append(out, argv[i])
	}
	return out
}

func isMode(value string) bool {
	for _, mode := range CompressionModes {
		if mode == value {
			return true
		}
	}
	return false
}

// readLitellmCompression resolves the policy for one host (host override
// first, then the shared default), falling back to local.
func readLitellmCompression(host string) string {
	stored := config.Load()
	if host != "" {
		if section := stored.HostSection(host); section != nil {
			if value, ok := section["litellmCompression"].(string); ok && isMode(value) {
				return value
			}
		}
	}
	if value, ok := stored["litellmCompression"].(string); ok && isMode(value) {
		return value
	}
	return "local"
}

// litellmGatewayWanted reports whether the shared default or any host
// section selects the gateway policy.
func litellmGatewayWanted() bool {
	if readLitellmCompression("") == "gateway" {
		return true
	}
	stored := config.Load()
	sections, ok := stored["hosts"].(map[string]any)
	if !ok {
		return false
	}
	for _, section := range sections {
		if record, ok := section.(map[string]any); ok && record["litellmCompression"] == "gateway" {
			return true
		}
	}
	return false
}

// effectiveLitellmCompression is the stack-wide policy: gateway when any
// host wants it, else the shared choice.
func effectiveLitellmCompression() string {
	if litellmGatewayWanted() {
		return "gateway"
	}
	return readLitellmCompression("")
}

func saveLitellmCompression(host, value string) bool {
	stored := config.Load()
	stored.Set("litellmCompression", value, host)
	return stored.Save() == nil
}

func saveLitellmGatewaySetting(key string, value any) bool {
	stored := config.Load()
	stored.Set(key, value, "")
	return stored.Save() == nil
}

func saveLitellmGatewayEnabled(enabled bool) bool {
	return saveLitellmGatewaySetting("litellmGatewayEnabled", enabled)
}

func printStatus(host string) {
	scope := ""
	hostFlag := ""
	if host != "" {
		scope = " for " + host
		hostFlag = " --host " + host
	}
	policy := readLitellmCompression(host)
	fmt.Printf("LiteLLM compression policy%s: %s\n", scope, policy)
	settings := Settings()
	if _, err := os.Stat(settings.ConfigFile); err != nil {
		fmt.Printf("Managed gateway: config missing at %s · write one with: tersio litellm init\n", settings.ConfigFile)
		return
	}
	raw, err := os.ReadFile(settings.ConfigFile)
	var problems []string
	if err == nil {
		problems = ValidateGatewayConfig(string(raw), settings.CompressorPort)
	} else {
		problems = []string{"config unreadable: " + err.Error()}
	}
	status := GatewayStatus()
	up := status.GatewayUp && status.CompressorUp
	gatewayPort, compressorPort := settings.Port, settings.CompressorPort
	if status.State != nil {
		gatewayPort, compressorPort = status.State.Gateway.Port, status.State.Compressor.Port
	}
	fmt.Printf("Managed gateway: %s · gateway %s on 127.0.0.1:%d · compressor %s on 127.0.0.1:%d\n",
		map[bool]string{true: "enabled", false: "disabled"}[settings.Enabled],
		map[bool]string{true: "up", false: "down"}[status.GatewayUp], gatewayPort,
		map[bool]string{true: "up", false: "down"}[status.CompressorUp], compressorPort)
	verdict := "valid"
	if len(problems) > 0 {
		verdict = strings.Join(problems, "; ")
	}
	fmt.Printf("Config: %s (%s)\n", settings.ConfigFile, verdict)
	// A half-up stack holds the port `start` wants, so the leftover goes first; doctor says the same.
	switch {
	case !up && (status.GatewayUp || status.CompressorUp):
		fmt.Println("Next: one half is still running; run: tersio litellm stop && tersio litellm start")
	case policy == "gateway" && !status.GatewayUp:
		// A state is not a consequence: with this policy and nothing answering, the models fail.
		fmt.Println("Next: litellm models fail closed until a gateway answers; run: tersio litellm enable, or point at an external gateway")
	case !up && settings.Enabled:
		if policy == "gateway" {
			fmt.Println("Next: tersio litellm start")
		} else {
			fmt.Printf("Next: start refuses under the %s policy; run: tersio litellm disable, or tersio litellm policy gateway%s, then start\n", policy, hostFlag)
		}
	}
}

// Run executes `tersio litellm` and returns the process exit code.
func Run(args []string) int {
	host, err := parseHostArg(args)
	if err != nil {
		fail(err.Error())
		return 1
	}
	words := positional(args)
	verb := "status"
	if len(words) > 0 {
		verb = strings.ToLower(words[0])
	}
	scope := ""
	hostFlag := ""
	if host != "" {
		scope = " for " + host
		hostFlag = " --host " + host
	}
	gatewayWanted := func() bool {
		if host != "" {
			return readLitellmCompression(host) == "gateway"
		}
		return litellmGatewayWanted()
	}
	startGate := func(why string) bool {
		if gatewayWanted() {
			return true
		}
		fail(fmt.Sprintf("set the policy first: tersio litellm policy gateway%s (%s)", hostFlag, why))
		return false
	}

	switch verb {
	case "status":
		printStatus(host)
		return 0

	case "policy":
		value := ""
		if len(words) > 1 {
			value = strings.ToLower(words[1])
		}
		if !isMode(value) {
			shown := value
			if shown == "" {
				shown = "(none)"
			}
			fmt.Printf("[fail] invalid policy: %s. Valid: %s\n", shown, strings.Join(CompressionModes, ", "))
			fmt.Println(usage)
			return 1
		}
		// The proxy is the transport for litellm/... models, not only the compressor: stopping it cuts
		// those requests off. Its guardrail is default_on, so a running stack keeps compressing under
		// `off` and compresses twice under `local`; neither can be changed at runtime. Refuse, and name
		// the explicit stop, so the cut-off is the user's decision rather than a side effect.
		if value != "gateway" {
			status := GatewayStatus()
			if status.State != nil && (status.GatewayUp || status.CompressorUp) {
				fail(fmt.Sprintf("the managed gateway is answering: stopping it would cut off litellm models, and leaving it running keeps its guardrail compressing. Run: tersio litellm stop, then: tersio litellm policy %s%s", value, hostFlag))
				return 1
			}
		}
		if !saveLitellmCompression(host, value) {
			fail("could not write the settings file")
			return 1
		}
		fmt.Printf("LiteLLM compression policy%s: %s. Applies from the next request; no restart.\n", scope, value)
		// Gateway ownership without a running gateway means those models fail closed at the proxy.
		// The probe only runs for a managed stack: an external gateway is not ours to detect.
		if value == "gateway" {
			managed := Settings().Enabled
			status := GatewayStatus()
			// The guardrail talks to the compressor, so a proxy without it fails closed too.
			if !managed || !(status.GatewayUp && status.CompressorUp) {
				fmt.Println("[warn] no managed gateway is up: litellm models fail until you run: tersio litellm enable (an external gateway needs litellmGatewayEnabled)")
			}
		}
		return 0

	case "set":
		key, raw := "", ""
		if len(words) > 1 {
			key = strings.TrimSpace(words[1])
		}
		if len(words) > 2 {
			raw = strings.TrimSpace(words[2])
		}
		if !contains(GatewaySettingKeys, key) {
			shown := key
			if shown == "" {
				shown = "(none)"
			}
			fail(fmt.Sprintf("unknown setting: %s. Valid: %s", shown, strings.Join(GatewaySettingKeys, ", ")))
			fmt.Println(usage)
			return 1
		}
		if key == "litellmGatewayConfig" {
			if raw == "" {
				fail("litellmGatewayConfig needs a file path")
				return 1
			}
			file, err := filepath.Abs(raw)
			if err != nil {
				fail(err.Error())
				return 1
			}
			if !saveLitellmGatewaySetting(key, file) {
				fail("could not write the settings file")
				return 1
			}
			fmt.Printf("LiteLLM config path: %s. Restart the stack to apply: tersio litellm stop && tersio litellm start\n", file)
			return 0
		}
		port, perr := strconv.ParseFloat(raw, 64)
		if perr != nil || port != float64(int64(port)) || port < 1 || port > 65535 {
			shown := raw
			if shown == "" {
				shown = "(none)"
			}
			fail(fmt.Sprintf("invalid port: %s. Expected an integer between 1 and 65535", shown))
			return 1
		}
		portInt := int(port)
		// Two owners on one port would make the second start fail with a message about a stranger's process.
		settings := Settings()
		other := settings.CompressorPort
		otherName := "compressor"
		if key == "litellmCompressorPort" {
			other, otherName = settings.Port, "gateway"
		}
		if portInt == other {
			fail(fmt.Sprintf("%s: %d is already the %s port", key, portInt, otherName))
			return 1
		}
		if !saveLitellmGatewaySetting(key, portInt) {
			fail("could not write the settings file")
			return 1
		}
		// The guardrail's api_base is the user's file, so a moved compressor port must be carried there by hand.
		follow := ""
		if key == "litellmCompressorPort" {
			follow = fmt.Sprintf(" Set the guardrail api_base to http://127.0.0.1:%d in %s.", portInt, settings.ConfigFile)
		}
		fmt.Printf("%s: %d.%s Restart the stack to apply: tersio litellm stop && tersio litellm start\n", key, portInt, follow)
		return 0

	case "init":
		settings := Settings()
		if _, err := os.Stat(settings.ConfigFile); err == nil {
			fmt.Printf("LiteLLM config already exists: %s\n", settings.ConfigFile)
			return 0
		}
		if err := os.MkdirAll(filepath.Dir(settings.ConfigFile), 0o755); err != nil {
			fail(err.Error())
			return 1
		}
		if err := os.WriteFile(settings.ConfigFile, []byte(ConfigTemplate(settings.CompressorPort)), 0o600); err != nil {
			fail(err.Error())
			return 1
		}
		fmt.Printf("Wrote %s. Set its model_list and upstream key, then: tersio litellm enable\n", settings.ConfigFile)
		return 0

	case "enable":
		// The guardrail must be the owner; enabling it under `local` compresses every litellm request twice.
		if !startGate("otherwise both sides compress the same request") {
			return 1
		}
		ok, detail := StartStack()
		if !ok {
			fail(detail)
			return 1
		}
		code := 0
		if !saveLitellmGatewayEnabled(true) {
			// The stack runs; report the flag failure but still say what started.
			fail("the stack runs but the enabled flag could not be written")
			code = 1
		}
		fmt.Printf("LiteLLM gateway: %s. Select a model as litellm/<alias>; native models stay unchanged.\n", detail)
		return code

	case "start":
		// Same invariant as `enable`: a managed stack only runs while the gateway owns compression,
		// or its guardrail would compress under `off` and compress twice under `local`.
		if !startGate("otherwise the guardrail and the session disagree") {
			return 1
		}
		ok, detail := StartStack()
		if !ok {
			fail(detail)
			return 1
		}
		fmt.Printf("LiteLLM gateway: %s\n", detail)
		return 0

	case "stop":
		ok, detail := StopStack()
		if !ok {
			fail(detail)
			return 1
		}
		fmt.Printf("LiteLLM gateway: %s\n", detail)
		if gatewayWanted() {
			fmt.Printf("[warn] the policy is still gateway: litellm models now fail closed until you run: tersio litellm policy local%s\n", hostFlag)
		}
		return 0

	case "disable":
		policy := effectiveLitellmCompression()
		// A running stack under `gateway` is the state this command must not create silently: those
		// models would fail closed with no proxy. The order below is the only one that works, because
		// changing the policy away from gateway is itself refused while the stack answers.
		status := GatewayStatus()
		answering := status.State != nil && (status.GatewayUp || status.CompressorUp)
		if answering && policy == "gateway" && !contains(args, "--force") {
			fail(fmt.Sprintf("the policy is gateway and the stack is answering, so stopping it now would leave litellm models fail closed. Run: tersio litellm stop, then: tersio litellm policy local%s, then: tersio litellm disable — or add --force to stop anyway and change the policy later", hostFlag))
			return 1
		}
		ok, detail := StopStack()
		if !ok {
			fail(detail)
			return 1
		}
		if !saveLitellmGatewayEnabled(false) {
			fail(fmt.Sprintf("%s — but the enabled flag could not be cleared; settings still say enabled", detail))
			return 1
		}
		fmt.Printf("LiteLLM gateway disabled: %s\n", detail)
		if policy == "gateway" {
			fmt.Printf("[warn] the policy is still gateway: litellm models fail closed until you run: tersio litellm policy local%s\n", hostFlag)
		}
		return 0
	}

	fmt.Printf("[fail] unknown litellm command: %s\n", verb)
	fmt.Println(usage)
	return 1
}

func contains(list []string, value string) bool {
	for _, item := range list {
		if item == value {
			return true
		}
	}
	return false
}
