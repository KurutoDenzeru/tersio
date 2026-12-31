package codexhook

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"unicode"

	"github.com/KurutoDenzeru/tersio/internal/config"
)

// Session mode storage: codex-session-modes.json in the Tersio home, as in
// the TS codexSessionFile(). Entries are keyed by sanitized session_id and
// hold only the five session mode keys plus updatedAt.
const (
	sessionModesFile = "codex-session-modes.json"
	sessionTTL       = 30 * 24 * 60 * 60 * 1000 // milliseconds
	sessionLimit     = 100
)

// ArgsMarker ends a managed prompt body; Codex appends the typed argument
// (or the raw argument-hint) after it.
const ArgsMarker = "<!-- tersio-args -->"

var sessionModeKeys = []string{
	"comboDefault", "cavemanDefault", "rtkDefault", "ponytailDefault", "tokenfoldDefault",
}

var modeValues = map[string]map[string]bool{
	"caveman":   {"off": true, "lite": true, "full": true, "ultra": true, "megacave": true, "megacave-lite": true, "megacave-full": true, "megacave-ultra": true, "wenyan": true, "wenyan-lite": true, "wenyan-full": true, "wenyan-ultra": true},
	"rtk":       {"off": true, "on": true},
	"ponytail":  {"off": true, "lite": true, "full": true, "ultra": true},
	"tokenfold": {"off": true, "on": true},
	"codegraph": {"off": true, "on": true},
}

type comboPreset struct {
	caveman  string
	rtk      bool
	ponytail string
}

var comboPresets = map[string]comboPreset{
	"off":      {caveman: "off", rtk: false, ponytail: "off"},
	"lite":     {caveman: "lite", rtk: true, ponytail: "lite"},
	"balanced": {caveman: "full", rtk: true, ponytail: "full"},
	"max":      {caveman: "ultra", rtk: true, ponytail: "ultra"},
}

// deriveLevel orders the presets as the TS COMBO_LEVELS object does.
var deriveOrder = []string{"off", "lite", "balanced", "max"}

// jsString mirrors String(value ?? ”) for the JSON values a hook payload
// can carry.
func jsString(value any) string {
	switch v := value.(type) {
	case nil:
		return ""
	case string:
		return v
	case bool:
		if v {
			return "true"
		}
		return "false"
	case float64:
		return strconv.FormatFloat(v, 'f', -1, 64)
	case float32:
		return strconv.FormatFloat(float64(v), 'f', -1, 32)
	case int:
		return strconv.Itoa(v)
	case int64:
		return strconv.FormatInt(v, 10)
	default:
		return fmt.Sprintf("%v", v)
	}
}

// normalizeInputCommand mirrors the TS helper: falsy values become "",
// then trim, lowercase, and strip any trailing run of . ! ? and space.
func normalizeInputCommand(value any) string {
	var raw string
	switch v := value.(type) {
	case nil:
		raw = ""
	case bool:
		if v {
			raw = "true"
		}
	case float64:
		if v != 0 {
			raw = jsString(v)
		}
	case string:
		raw = v
	default:
		raw = jsString(v)
	}
	text := strings.ToLower(strings.TrimSpace(raw))
	return strings.TrimRightFunc(text, func(r rune) bool {
		return r == '.' || r == '!' || r == '?' || unicode.IsSpace(r)
	})
}

// normalizeMode validates a mode value the way session-state.ts does. The
// second result reports validity; rtk accepts booleans, caveman renames the
// legacy wenyan spelling to megacave.
func normalizeMode(name string, value any) (string, bool) {
	if name == "rtk" {
		if flag, ok := value.(bool); ok {
			if flag {
				return "on", true
			}
			return "off", true
		}
	}
	mode := strings.ToLower(strings.TrimSpace(jsString(value)))
	if !modeValues[name][mode] {
		return "", false
	}
	if name != "caveman" {
		return mode, true
	}
	// Only a leading wenyan is renamed, as in the anchored TS regex; the
	// accepted values all carry it as a prefix.
	if strings.HasPrefix(mode, "wenyan") {
		mode = "megacave" + mode[len("wenyan"):]
	}
	if mode == "megacave" {
		return "megacave-full", true
	}
	return mode, true
}

// deriveLevel names the preset a caveman/rtk/ponytail triple matches, or
// "custom" when no preset owns it.
func deriveLevel(caveman, rtk, ponytail string) string {
	for _, level := range deriveOrder {
		preset := comboPresets[level]
		if preset.caveman == caveman && boolString(preset.rtk) == rtk && preset.ponytail == ponytail {
			return level
		}
	}
	return "custom"
}

func boolString(flag bool) string {
	if flag {
		return "on"
	}
	return "off"
}

// formatStatus is the one status string every surface renders.
func formatStatus(level, caveman, rtk, ponytail, tokenfold, codegraph string) string {
	if level == "off" && caveman == "off" && rtk == "off" && ponytail == "off" && tokenfold == "off" && codegraph == "off" {
		return "🧩 OFF"
	}
	label := "CUSTOM"
	if level != "off" && level != "custom" {
		label = strings.ToUpper(level)
	}
	return fmt.Sprintf("🧩 %s | 🪨 caveman:%s | 🗜️ rtk:%s | 🍃 tokenfold:%s | 🧠 ponytail:%s | 🕸️ codegraph:%s",
		label, strings.ToUpper(caveman), strings.ToUpper(rtk), strings.ToUpper(tokenfold), strings.ToUpper(ponytail), strings.ToUpper(codegraph))
}

// readMode resolves one mode key: a per-session patch wins, then the
// hosts.codex section, then the shared default. A present-but-foreign type
// (or JSON null, which the TS ?? skips) yields no value. Only string,
// boolean, and number values survive, as in the TS readMode.
func readMode(key string, sessionID any) (any, bool) {
	if value, ok := readSessionMode(sessionID, key); ok {
		return value, true
	}
	settings := config.Load()
	if section := settings.HostSection("codex"); section != nil {
		if value, present := section[key]; present && value != nil {
			return scalarOrNil(value)
		}
	}
	if value, present := settings[key]; present && value != nil {
		return scalarOrNil(value)
	}
	return nil, false
}

func scalarOrNil(value any) (any, bool) {
	switch value.(type) {
	case string, bool, float64, int, int64:
		return value, true
	}
	return nil, false
}

func modeValueOrNil(key string, sessionID any) any {
	if value, ok := readMode(key, sessionID); ok {
		return value
	}
	return nil
}

func normalizedOrOff(name, key string, sessionID any) string {
	if mode, ok := normalizeMode(name, modeValueOrNil(key, sessionID)); ok {
		return mode
	}
	return "off"
}

// CodexModeContext is the developer context Codex receives before each
// prompt: the active caveman and ponytail blocks, in that order.
func CodexModeContext(sessionID any) string {
	var blocks []string
	if caveman, ok := normalizeMode("caveman", modeValueOrNil("cavemanDefault", sessionID)); ok && caveman != "off" {
		blocks = append(blocks, cavemanInstruction(caveman))
	}
	if ponytail, ok := normalizeMode("ponytail", modeValueOrNil("ponytailDefault", sessionID)); ok && ponytail != "off" {
		blocks = append(blocks, ponytailInstructions(ponytail))
	}
	return strings.Join(blocks, "\n\n")
}

// CodexStatusLine is the one combo line every surface renders, sent to
// Codex as its own systemMessage.
func CodexStatusLine(sessionID any) string {
	caveman := normalizedOrOff("caveman", "cavemanDefault", sessionID)
	rtk := normalizedOrOff("rtk", "rtkDefault", sessionID)
	ponytail := normalizedOrOff("ponytail", "ponytailDefault", sessionID)
	tokenfold := normalizedOrOff("tokenfold", "tokenfoldDefault", sessionID)
	codegraph := readCodegraphDefault()
	return formatStatus(deriveLevel(caveman, rtk, ponytail), caveman, rtk, ponytail, tokenfold, codegraph)
}

// CodexStopPatch returns the mode patch for a whole-message stop phrase, or
// nil when the prompt is not exactly one. "add normal mode to the design"
// changes nothing.
func CodexStopPatch(prompt any) map[string]any {
	switch normalizeInputCommand(prompt) {
	case "normal mode":
		return map[string]any{"cavemanDefault": "off", "ponytailDefault": "off"}
	case "stop caveman", "caveman off":
		return map[string]any{"cavemanDefault": "off"}
	case "stop ponytail", "ponytail off":
		return map[string]any{"ponytailDefault": "off"}
	}
	return nil
}

// ManagedPrompt is a custom-prompt body Codex expanded for a /prompts:*
// entry: the command named in its marker and the typed argument after the
// args marker.
type ManagedPrompt struct {
	Command string
	Value   string
}

var managedPromptMarker = regexp.MustCompile(`<!-- tersio-managed prompt: ([a-z]+) -->`)

// CodexManagedPrompt recognises a managed prompt body. An empty submission
// arrives as the literal <...> placeholder, which is not a value.
func CodexManagedPrompt(prompt any) *ManagedPrompt {
	text := strings.ReplaceAll(jsString(prompt), "\r\n", "\n")
	match := managedPromptMarker.FindStringSubmatch(text)
	if match == nil || !strings.Contains(text, ArgsMarker) {
		return nil
	}
	raw := strings.TrimSpace(text[strings.LastIndex(text, ArgsMarker)+len(ArgsMarker):])
	value := strings.ToLower(raw)
	if strings.HasPrefix(raw, "<") && strings.HasSuffix(raw, ">") {
		value = ""
	}
	return &ManagedPrompt{Command: match[1], Value: value}
}

// SlashCommand is a recognised /command: the session patch it requests
// (possibly empty) and the message the hook answers with.
type SlashCommand struct {
	Patch   map[string]any
	Message string
}

var slashCommandPattern = regexp.MustCompile(`^\/(combo|caveman|ponytail|rtk|tokenfold|codegraph|tersio)(?:\s+(.+))?$`)

// CodexSlashCommand parses a literally-typed mode command. Unknown commands
// and bare prompts return nil.
func CodexSlashCommand(prompt any, sessionID any) *SlashCommand {
	match := slashCommandPattern.FindStringSubmatch(normalizeInputCommand(prompt))
	if match == nil {
		return nil
	}
	command := match[1]
	value := strings.ToLower(strings.TrimSpace(match[2]))
	switch command {
	case "combo":
		if value == "help" {
			return &SlashCommand{Patch: map[string]any{}, Message: "Tersio Combo presets: off, lite, balanced, max. Use /combo <level>, or /combo status to read the current one."}
		}
		if value == "" || value == "status" {
			current := "custom"
			if v, ok := readMode("comboDefault", sessionID); ok {
				current = jsString(v)
			}
			caveman := "off"
			if v, ok := readMode("cavemanDefault", sessionID); ok {
				caveman = jsString(v)
			}
			rtk := "off"
			if v, ok := readMode("rtkDefault", sessionID); ok {
				if flag, isBool := v.(bool); isBool && flag {
					rtk = "on"
				}
			}
			ponytail := "off"
			if v, ok := readMode("ponytailDefault", sessionID); ok {
				ponytail = jsString(v)
			}
			return &SlashCommand{Patch: map[string]any{}, Message: fmt.Sprintf("Tersio Combo is %s (caveman=%s, rtk=%s, ponytail=%s). Use /combo off, lite, balanced, or max.", current, caveman, rtk, ponytail)}
		}
		preset, ok := comboPresets[value]
		if !ok {
			return &SlashCommand{Patch: map[string]any{}, Message: fmt.Sprintf("Tersio Combo: unknown level \"%s\". Use off, lite, balanced, or max.", value)}
		}
		return &SlashCommand{
			Patch: map[string]any{
				"comboDefault":    value,
				"cavemanDefault":  preset.caveman,
				"rtkDefault":      preset.rtk,
				"ponytailDefault": preset.ponytail,
			},
			Message: fmt.Sprintf("Tersio Combo set to %s for Codex. It applies to the rest of this session.", value),
		}
	case "caveman", "ponytail":
		key := command + "Default"
		if value == "" || value == "status" {
			return &SlashCommand{Patch: map[string]any{}, Message: fmt.Sprintf("Tersio %s is %s. Use /%s <level>.", command, normalizedOrOff(command, key, sessionID), command)}
		}
		if level, ok := normalizeMode(command, value); ok {
			return &SlashCommand{Patch: map[string]any{key: level}, Message: fmt.Sprintf("Tersio %s set to %s for Codex. It applies to the rest of this session.", command, level)}
		}
		return &SlashCommand{Patch: map[string]any{}, Message: fmt.Sprintf("Tersio %s: unknown level \"%s\".", command, value)}
	case "rtk":
		return &SlashCommand{Patch: map[string]any{}, Message: "RTK is explanatory on Codex v1: Codex does not rewrite shell calls through Tersio."}
	case "tokenfold":
		if value == "" || value == "status" {
			return &SlashCommand{Patch: map[string]any{}, Message: fmt.Sprintf("Tersio tokenfold is %s. Use /tokenfold on or /tokenfold off.", normalizedOrOff("tokenfold", "tokenfoldDefault", sessionID))}
		}
		if level, ok := normalizeMode("tokenfold", value); ok {
			return &SlashCommand{Patch: map[string]any{"tokenfoldDefault": level}, Message: fmt.Sprintf("Tersio tokenfold set to %s for Codex. The endpoint route applies at install or from the dashboard switch.", level)}
		}
		return &SlashCommand{Patch: map[string]any{}, Message: fmt.Sprintf("Tersio tokenfold: unknown value \"%s\". Use on or off.", value)}
	case "codegraph":
		if value == "" || value == "status" {
			return &SlashCommand{Patch: map[string]any{}, Message: fmt.Sprintf("Tersio codegraph is %s. Use /codegraph on or /codegraph off.", readCodegraphDefault())}
		}
		if value != "on" && value != "off" {
			return &SlashCommand{Patch: map[string]any{}, Message: fmt.Sprintf("Tersio codegraph: unknown value \"%s\". Use on or off.", value)}
		}
		return &SlashCommand{Patch: map[string]any{"codegraphDefault": value}, Message: fmt.Sprintf("Tersio codegraph set to %s for Codex. The index sync hook follows the same switch.", value)}
	}
	return &SlashCommand{Patch: map[string]any{}, Message: "Tersio: use /combo, /caveman, /ponytail, /rtk, /tokenfold, or /codegraph."}
}

// BlockOutput is the hook answer for a command: Codex renders reason and
// drops systemMessage, so the status line rides the reason as a second
// line.
type BlockOutput struct {
	Decision string `json:"decision"`
	Reason   string `json:"reason"`
}

// CodexBlockOutput builds the blocked-command answer.
func CodexBlockOutput(message, status string) BlockOutput {
	reason := message
	if status != "" {
		reason = message + "\n\n" + status
	}
	return BlockOutput{Decision: "block", Reason: reason}
}

// HookSpecificOutput carries the developer context for a prompt hook.
type HookSpecificOutput struct {
	HookEventName     string `json:"hookEventName"`
	AdditionalContext string `json:"additionalContext"`
}

// HookOutput is the JSON Codex expects from a prompt hook. Empty context and
// no status is a successful no-op.
type HookOutput struct {
	Continue           bool                `json:"continue"`
	HookSpecificOutput *HookSpecificOutput `json:"hookSpecificOutput,omitempty"`
	SystemMessage      string              `json:"systemMessage,omitempty"`
}

// CodexHookOutput builds the normal hook answer.
func CodexHookOutput(context, status string) HookOutput {
	output := HookOutput{Continue: true}
	if strings.TrimSpace(context) != "" {
		output.HookSpecificOutput = &HookSpecificOutput{HookEventName: "UserPromptSubmit", AdditionalContext: context}
	}
	if status != "" {
		output.SystemMessage = status
	}
	return output
}
