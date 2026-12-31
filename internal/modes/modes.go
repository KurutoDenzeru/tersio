// Package modes is the tersio modes command: read or set the shared session defaults.
package modes

import (
	"fmt"
	"strings"

	"github.com/KurutoDenzeru/tersio/internal/activity"
	"github.com/KurutoDenzeru/tersio/internal/config"
	"github.com/KurutoDenzeru/tersio/internal/hosts"
)

// field is one default the command can read or write.
type field struct {
	key    string
	values []string
	bool   bool
}

var fields = map[string]field{
	"combo":          {key: "comboDefault", values: config.ComboLevels},
	"caveman":        {key: "cavemanDefault", values: config.CavemanModes},
	"rtk":            {key: "rtkDefault", bool: true},
	"ponytail":       {key: "ponytailDefault", values: config.PonytailModes},
	"tokenfold":      {key: "tokenfoldDefault", values: config.TokenfoldModes},
	"codegraph":      {key: "codegraphDefault", values: []string{"on", "off"}},
	"codegraph-sync": {key: "codegraphSync", values: config.CodegraphSyncModes},
	"currency":       {key: "currency"},
}

var order = []string{"combo", "caveman", "rtk", "ponytail", "tokenfold", "codegraph", "codegraph-sync", "currency"}

func parseHost(args []string) (string, []string, error) {
	var host string
	var rest []string
	for i := 0; i < len(args); i++ {
		if args[i] == "--host" {
			if i+1 >= len(args) {
				return "", nil, fmt.Errorf("--host needs an agent name")
			}
			host = args[i+1]
			i++
			continue
		}
		if strings.HasPrefix(args[i], "-") {
			continue
		}
		rest = append(rest, args[i])
	}
	if host != "" {
		if _, ok := hosts.Find(host); !ok {
			return "", nil, fmt.Errorf("unknown host: %s", host)
		}
	}
	return host, rest, nil
}

func current(settings config.Settings, name, host string) string {
	spec := fields[name]
	if spec.bool {
		if settings.Bool(spec.key, host, false) {
			return "on"
		}
		return "off"
	}
	fallback := "off"
	switch name {
	case "currency":
		fallback = "USD"
	case "codegraph":
		fallback = "on"
	case "codegraph-sync":
		fallback = "live"
	}
	return settings.String(spec.key, host, fallback)
}

func onOff(value string) (bool, bool) {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "on", "true", "enable", "enabled":
		return true, true
	case "off", "false", "disable", "disabled":
		return false, true
	default:
		return false, false
	}
}

// Run prints the defaults, or sets one. It returns the process exit code.
func Run(args []string) int {
	host, words, err := parseHost(args)
	if err != nil {
		fmt.Println("[fail] " + err.Error())
		return 1
	}
	settings := config.Load()
	if len(words) == 0 {
		for _, name := range order {
			fmt.Printf("%-15s %s\n", name, current(settings, name, host))
		}
		return 0
	}
	name := strings.ToLower(words[0])
	spec, ok := fields[name]
	if !ok {
		fmt.Printf("[fail] unknown mode: %s\n", name)
		return 1
	}
	if len(words) == 1 {
		fmt.Println(current(settings, name, host))
		return 0
	}
	value := strings.ToLower(words[1])
	if name == "combo" && (value == "help" || value == "?") {
		fmt.Println("Combo presets: off, lite, balanced, max. lite/balanced/max set caveman, RTK, and Ponytail together.")
		return 0
	}
	if name == "combo" {
		aliases := map[string]string{"ultra": "max", "full": "balanced", "medium": "lite"}
		if alias, ok := aliases[value]; ok {
			value = alias
		}
	}
	if spec.bool {
		flag, valid := onOff(value)
		if !valid {
			fmt.Printf("[fail] %s takes on or off\n", name)
			return 1
		}
		settings.Set(spec.key, flag, host)
	} else {
		if len(spec.values) > 0 && !config.Valid(value, spec.values) {
			fmt.Printf("[fail] %s takes: %s\n", name, strings.Join(spec.values, ", "))
			return 1
		}
		settings.Set(spec.key, value, host)
		if name == "combo" {
			presets := map[string][3]any{
				"off": {"off", false, "off"}, "lite": {"lite", true, "lite"},
				"balanced": {"full", true, "full"}, "max": {"ultra", true, "ultra"},
			}
			p := presets[value]
			settings.Set("cavemanDefault", p[0], host)
			settings.Set("rtkDefault", p[1], host)
			settings.Set("ponytailDefault", p[2], host)
		}
	}
	if name == "codegraph-sync" && host != "" {
		fmt.Println("[fail] codegraph-sync applies to every agent; drop --host")
		return 1
	}
	if err := settings.Save(); err != nil {
		fmt.Println("[fail] could not save settings: " + err.Error())
		return 1
	}
	activity.Record("mode", "Changed session default", name+" = "+value, true)
	if host != "" {
		fmt.Printf("[ok] %s = %s for %s\n", name, value, host)
	} else {
		fmt.Printf("[ok] %s = %s\n", name, value)
	}
	return 0
}
