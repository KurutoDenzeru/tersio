// Package install writes and removes Tersio for every host: the extension tree,
// the host's own plugin command, the MCP entry, and the session defaults.
package install

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/KurutoDenzeru/tersio/internal/activity"
	"github.com/KurutoDenzeru/tersio/internal/codegraph"
	"github.com/KurutoDenzeru/tersio/internal/config"
	"github.com/KurutoDenzeru/tersio/internal/hosts"
	"github.com/KurutoDenzeru/tersio/internal/litellm"
	"github.com/KurutoDenzeru/tersio/internal/mcpconfig"
	"github.com/KurutoDenzeru/tersio/internal/tokenfold"
	"github.com/KurutoDenzeru/tersio/internal/tree"
	"github.com/KurutoDenzeru/tersio/internal/ui"
	"github.com/KurutoDenzeru/tersio/internal/update"
)

// Binary operations are overridable in tests.
var (
	installTokenfold = tokenfold.InstallBundle
	installCodegraph = codegraph.Install
	installPonytail  = update.UpdatePonytail
	removeTokenfold  = tokenfold.Uninstall
	removeCodegraph  = codegraph.Uninstall
	removePonytail   = update.UninstallPonytail
	removeCaveman    = update.UninstallCaveman
)

type options struct {
	host          string
	dryRun        bool
	verbose       bool
	yes           bool
	combo         string
	caveman       string
	ponytail      string
	rtk           string
	tokenfold     string
	codegraph     string
	codegraphSync string
	keepPonytail  bool
	removeRtk     bool
	noMcp         bool
	binaries      bool
	binary        string
}

func valueFlag(args []string, i int, name string) (string, error) {
	if i+1 >= len(args) {
		return "", fmt.Errorf("%s needs a value", name)
	}
	return args[i+1], nil
}

func parse(args []string) (options, error) {
	var opts options
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--host":
			v, err := valueFlag(args, i, "--host")
			if err != nil {
				return opts, err
			}
			opts.host = v
			i++
		case "--dry-run":
			opts.dryRun = true
		case "--verbose":
			opts.verbose = true
		case "--yes", "-y":
			opts.yes = true
		case "--combo-default":
			v, err := valueFlag(args, i, "--combo-default")
			if err != nil {
				return opts, err
			}
			if !config.Valid(v, config.ComboLevels) {
				return opts, fmt.Errorf("invalid --combo-default: %s. Valid: %s", v, strings.Join(config.ComboLevels, ", "))
			}
			opts.combo = v
			i++
		case "--caveman-default":
			v, err := valueFlag(args, i, "--caveman-default")
			if err != nil {
				return opts, err
			}
			if !config.Valid(v, config.CavemanModes) {
				return opts, fmt.Errorf("invalid --caveman-default: %s. Valid: %s", v, strings.Join(config.CavemanModes, ", "))
			}
			opts.caveman = v
			i++
		case "--ponytail-default":
			v, err := valueFlag(args, i, "--ponytail-default")
			if err != nil {
				return opts, err
			}
			if !config.Valid(v, config.PonytailModes) {
				return opts, fmt.Errorf("invalid --ponytail-default: %s. Valid: %s", v, strings.Join(config.PonytailModes, ", "))
			}
			opts.ponytail = v
			i++
		case "--rtk-default":
			v, err := valueFlag(args, i, "--rtk-default")
			if err != nil {
				return opts, err
			}
			if v != "on" && v != "off" && v != "inherit" {
				return opts, fmt.Errorf("invalid --rtk-default: %s. Valid: on, off, inherit", v)
			}
			opts.rtk = v
			i++
		case "--tokenfold-default":
			v, err := valueFlag(args, i, "--tokenfold-default")
			if err != nil {
				return opts, err
			}
			if !config.Valid(v, config.TokenfoldModes) {
				return opts, fmt.Errorf("invalid --tokenfold-default: %s. Valid: %s", v, strings.Join(config.TokenfoldModes, ", "))
			}
			opts.tokenfold = v
			i++
		case "--codegraph-default":
			v, err := valueFlag(args, i, "--codegraph-default")
			if err != nil {
				return opts, err
			}
			if v != "on" && v != "off" {
				return opts, fmt.Errorf("invalid --codegraph-default: %s. Valid: on, off", v)
			}
			opts.codegraph = v
			i++
		case "--codegraph-sync":
			v, err := valueFlag(args, i, "--codegraph-sync")
			if err != nil {
				return opts, err
			}
			if !config.Valid(v, config.CodegraphSyncModes) {
				return opts, fmt.Errorf("invalid --codegraph-sync: %s. Valid: %s", v, strings.Join(config.CodegraphSyncModes, ", "))
			}
			opts.codegraphSync = v
			i++
		case "--keep-ponytail":
			opts.keepPonytail = true
		case "--remove-ponytail":
			opts.keepPonytail = false
		case "--remove-rtk":
			opts.removeRtk = true
		case "--no-mcp":
			opts.noMcp = true
		case "--binaries":
			opts.binaries = true
		case "--binary":
			v, err := valueFlag(args, i, "--binary")
			if err != nil {
				return opts, err
			}
			if v != "tokenfold" && v != "codegraph" && v != "ponytail" && v != "caveman" {
				return opts, fmt.Errorf("invalid --binary: %s. Valid: tokenfold, codegraph, ponytail", v)
			}
			opts.binary = v
			i++
		}
	}
	if opts.binaries && opts.binary != "" {
		return opts, fmt.Errorf("use --binaries or --binary, not both")
	}
	if opts.host != "" {
		if _, ok := hosts.Find(opts.host); !ok {
			return opts, fmt.Errorf("unknown host: %s", opts.host)
		}
	}
	return opts, nil
}

// installBinaries downloads the add-on bundles the install enabled.
func installBinaries(opts options) {
	ponytailLevel := opts.ponytail
	if ponytailLevel == "" && opts.combo != "" {
		_, _, ponytailLevel = ComboPreset(opts.combo)
	}
	ponytailWanted := ponytailLevel != "" && ponytailLevel != "off"
	if opts.dryRun {
		if opts.tokenfold == "on" {
			fmt.Println("  [dry-run] would install 🍃 tokenfold")
		}
		if opts.codegraph == "on" {
			fmt.Println("  [dry-run] would install 🕸️ codegraph")
		}
		if ponytailWanted {
			fmt.Println("  [dry-run] would install 🧠 ponytail")
		}
		return
	}
	install := func(label string, fn func() (string, error)) {
		version, err := fn()
		if err != nil {
			fmt.Printf("  [warn] %s install failed: %v\n", label, err)
			return
		}
		fmt.Printf("  [ok] %s %s installed\n", label, version)
	}
	if opts.tokenfold == "on" {
		install("🍃 tokenfold", installTokenfold)
	}
	if opts.codegraph == "on" {
		install("🕸️ codegraph", installCodegraph)
	}
	if ponytailWanted {
		install("🧠 ponytail", installPonytail)
	}
}

func removeBinary(name string, dryRun bool) bool {
	labels := map[string]string{"tokenfold": "🍃 tokenfold", "codegraph": "🕸️ codegraph", "ponytail": "🧠 ponytail", "caveman": "🪨 caveman"}
	label := labels[name]
	if dryRun {
		fmt.Printf("  [dry-run] would remove %s\n", label)
		return true
	}
	fns := map[string]func() (bool, error){
		"tokenfold": removeTokenfold,
		"codegraph": removeCodegraph,
		"ponytail":  removePonytail,
		"caveman":   removeCaveman,
	}
	removed, err := fns[name]()
	if err != nil {
		fmt.Printf("  [fail] %s: %v\n", label, err)
		return false
	}
	if !removed {
		fmt.Printf("  [skip] %s not installed\n", label)
		return true
	}
	fmt.Printf("  [rm] %s\n", label)
	return true
}

func uninstallBinaries(opts options) int {
	names := []string{"tokenfold", "codegraph", "ponytail", "caveman"}
	if opts.binary != "" {
		names = []string{opts.binary}
	}
	code := 0
	for _, name := range names {
		if !removeBinary(name, opts.dryRun) {
			code = 1
		}
	}
	return code
}

// ComboPreset is what a Combo preset implies when no per-mode flag overrides it.
func ComboPreset(combo string) (caveman string, rtkOn bool, ponytail string) {
	switch combo {
	case "lite":
		return "lite", true, "lite"
	case "balanced":
		return "full", true, "full"
	case "max":
		return "ultra", true, "ultra"
	default: // off
		return "off", false, "off"
	}
}

// writeDefaults sets the session defaults an install leaves behind, never overwriting
// a value already set, then applies any --*-default flags on top. The codegraph sync
// interval is shared, so it is written to the flat store for every host.
func writeDefaults(host string, opts options) {
	settings := config.Load()
	base := map[string]any{
		"comboDefault":     "lite",
		"cavemanDefault":   "lite",
		"rtkDefault":       true,
		"ponytailDefault":  "lite",
		"tokenfoldDefault": "off",
		"codegraphDefault": "on",
		"codegraphSync":    "live",
	}
	changed := false
	for key, value := range base {
		if _, ok := settings.Get(key, host); !ok {
			settings.Set(key, value, host)
			changed = true
		}
	}
	set := func(key string, value any) {
		settings.Set(key, value, host)
		changed = true
	}
	if opts.combo != "" {
		set("comboDefault", opts.combo)
		caveman, rtkOn, ponytail := ComboPreset(opts.combo)
		if opts.caveman == "" {
			set("cavemanDefault", caveman)
		}
		if opts.rtk == "" {
			set("rtkDefault", rtkOn)
		}
		if opts.ponytail == "" {
			set("ponytailDefault", ponytail)
		}
	}
	if opts.caveman != "" {
		set("cavemanDefault", opts.caveman)
	}
	if opts.rtk != "" {
		if opts.rtk == "inherit" {
			set("rtkDefault", "inherit")
		} else {
			set("rtkDefault", opts.rtk == "on")
		}
	}
	if opts.ponytail != "" {
		set("ponytailDefault", opts.ponytail)
	}
	if opts.tokenfold != "" {
		set("tokenfoldDefault", opts.tokenfold)
	}
	if opts.codegraph != "" {
		set("codegraphDefault", opts.codegraph)
	}
	if opts.codegraphSync != "" {
		settings.Set("codegraphSync", opts.codegraphSync, "")
		changed = true
	}
	if changed {
		_ = settings.Save()
	}
}

// targets picks the hosts to act on: --host wins, then a TTY picker, then every
// installed host.
func targets(opts options) []hosts.Host {
	if opts.host != "" {
		h, _ := hosts.Find(opts.host)
		return []hosts.Host{h}
	}
	installed := hosts.InstalledHosts()
	if !opts.yes && ui.TTY() && len(installed) > 1 {
		choices := make([]ui.Choice, 0, len(installed))
		initial := make([]string, 0, len(installed))
		for _, h := range installed {
			choices = append(choices, ui.Choice{Value: h.ID, Label: h.Label})
			initial = append(initial, h.ID)
		}
		if result := ui.MultiSelect("Install Tersio for which agents?", choices, initial); result.Status == "selected" && len(result.Values) > 0 {
			var picked []hosts.Host
			for _, id := range result.Values {
				if h, ok := hosts.Find(id); ok {
					picked = append(picked, h)
				}
			}
			if len(picked) > 0 {
				return picked
			}
		}
	}
	return installed
}

// promptDefaults asks the same setup questions the clack flow did when a terminal
// has not already answered them through flags.
func promptDefaults(opts *options) {
	if opts.yes || opts.dryRun || !ui.TTY() {
		return
	}
	if opts.combo == "" && opts.caveman == "" && opts.rtk == "" && opts.ponytail == "" {
		res := ui.Select("Session-start defaults — Combo preset", []ui.Choice{
			{Value: "off", Label: "off"},
			{Value: "lite", Label: "lite (recommended)", Hint: "caveman=lite, rtk=on, ponytail=lite"},
			{Value: "balanced", Label: "balanced", Hint: "caveman=full, rtk=on, ponytail=full"},
			{Value: "max", Label: "max", Hint: "caveman=ultra, rtk=on, ponytail=ultra"},
		}, "lite")
		if res.Status == "selected" {
			opts.combo = res.Value
		}
	}
	if opts.tokenfold == "" {
		already := litellm.ResolveTokenfoldBinary() != ""
		question := "🍃 Tokenfold — optional token-saver. Download the bundled proxy and enable it?"
		if already {
			question = "🍃 Tokenfold — already installed. Enable it for new sessions?"
		}
		if res := ui.Confirm(question, already); res.Status == "confirmed" && res.Value {
			if !already {
				if _, err := tokenfold.InstallBundle(); err != nil {
					fmt.Printf("  [warn] Tokenfold download failed: %v\n", err)
				}
			}
			if litellm.ResolveTokenfoldBinary() == "" {
				fmt.Println("  [warn] Tokenfold binary is not reachable — enable it later")
			} else {
				opts.tokenfold = "on"
			}
		}
	}
	if opts.codegraph == "" {
		res := ui.Select("🕸️ CodeGraph — optional code intelligence (symbol index, callers, blast radius). Enable it?", []ui.Choice{
			{Value: "on", Label: "Yes (default)", Hint: "the bundle downloads into ~/.tersio/codegraph"},
			{Value: "off", Label: "No (optional)", Hint: "enable later: tersio modes codegraph on"},
		}, "on")
		if res.Status == "selected" {
			opts.codegraph = res.Value
		}
	}
	if !opts.noMcp {
		res := ui.Confirm("Add the Tersio MCP server to your agents? Gives the agent usage, modes and savings as tools (optional)", true)
		if res.Status == "confirmed" && !res.Value {
			opts.noMcp = true
		}
	}
}

// registerOmpSkills adds the bundled skills directory to OMP's customDirectories.
func registerOmpSkills(source string, dryRun bool) {
	h, ok := hosts.Find("omp")
	if !ok || h.AgentDir == nil {
		return
	}
	skills := filepath.Join(source, "skills")
	if _, err := os.Stat(skills); err != nil {
		skills = filepath.Join(source, "extensions", "ponytail", "skills")
		if _, err := os.Stat(skills); err != nil {
			return
		}
	}
	settingsPath := filepath.Join(h.AgentDir(), "settings.json")
	data := map[string]any{}
	if raw, err := os.ReadFile(settingsPath); err == nil {
		_ = json.Unmarshal(raw, &data)
	}
	skillsObj, _ := data["skills"].(map[string]any)
	if skillsObj == nil {
		skillsObj = map[string]any{}
	}
	dirs, _ := skillsObj["customDirectories"].([]any)
	for _, dir := range dirs {
		if s, ok := dir.(string); ok && s == skills {
			return
		}
	}
	if dryRun {
		fmt.Printf("  [dry-run] would register %s as an OMP skill directory\n", skills)
		return
	}
	skillsObj["customDirectories"] = append(dirs, skills)
	data["skills"] = skillsObj
	body, _ := json.MarshalIndent(data, "", "  ")
	_ = os.MkdirAll(filepath.Dir(settingsPath), 0o755)
	if err := os.WriteFile(settingsPath, append(body, '\n'), 0o644); err == nil {
		fmt.Println("  [write] /skill commands registered")
	}
}

func stripJSONC(raw []byte) []byte {
	out := make([]byte, 0, len(raw))
	inString, escaped := false, false
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if inString {
			out = append(out, c)
			if escaped {
				escaped = false
			} else if c == '\\' {
				escaped = true
			} else if c == '"' {
				inString = false
			}
			continue
		}
		if c == '"' {
			inString = true
			out = append(out, c)
			continue
		}
		if c == '/' && i+1 < len(raw) && raw[i+1] == '/' {
			for i < len(raw) && raw[i] != '\n' {
				i++
			}
			if i < len(raw) {
				out = append(out, '\n')
			}
			continue
		}
		if c == '/' && i+1 < len(raw) && raw[i+1] == '*' {
			i += 2
			for i+1 < len(raw) && !(raw[i] == '*' && raw[i+1] == '/') {
				i++
			}
			i++
			continue
		}
		out = append(out, c)
	}
	return out
}

// ensureOpencodeEntry adds the plugin directory to opencode.json so the written tree loads.
func EnsureOpencodeEntry(h hosts.Host, dryRun bool) {
	if h.ID != "opencode" || h.AgentDir == nil {
		return
	}
	dir := h.AgentDir()
	file := filepath.Join(dir, "opencode.json")
	if _, err := os.Stat(filepath.Join(dir, "opencode.jsonc")); err == nil {
		file = filepath.Join(dir, "opencode.jsonc")
	}
	entry := filepath.Join(dir, "plugins", "tersio")
	data := map[string]any{}
	if raw, err := os.ReadFile(file); err == nil && strings.TrimSpace(string(raw)) != "" {
		if json.Unmarshal(stripJSONC(raw), &data) != nil {
			data = map[string]any{}
		}
	}
	plugins, _ := data["plugins"].([]any)
	for _, p := range plugins {
		if s, ok := p.(string); ok && s == entry {
			return
		}
	}
	if dryRun {
		fmt.Printf("  [dry-run] would register %s in %s\n", entry, file)
		return
	}
	data["plugins"] = append(plugins, entry)
	body, _ := json.MarshalIndent(data, "", "  ")
	if err := os.WriteFile(file, append(body, '\n'), 0o644); err == nil {
		fmt.Printf("  [write] OpenCode plugin entry in %s\n", file)
	}
}

// Run is the tersio install command.
func Run(args []string) int {
	opts, err := parse(args)
	if err != nil {
		fmt.Println("[fail] " + err.Error())
		return 1
	}
	promptDefaults(&opts)
	source, sourceErr := tree.SourceDir()
	list := targets(opts)
	if len(list) == 0 {
		fmt.Println("[skip] no agent host is installed")
		return 0
	}
	for _, h := range list {
		if dir := h.ExtensionsDir(); dir != "" {
			if sourceErr != nil {
				fmt.Printf("  [fail] %s: %v\n", h.Label, sourceErr)
				return 1
			}
			if opts.dryRun {
				fmt.Printf("  [dry-run] %s: would write %d files to %s\n", h.Label, len(tree.FilesFor(h.ID)), dir)
			} else if written, err := tree.Install(h, source, false); err != nil {
				fmt.Printf("  [fail] %s: %v\n", h.Label, err)
				return 1
			} else {
				fmt.Printf("  [write] %s — %d files in %s\n", h.Label, len(written), dir)
			}
		} else if cmd := h.InstallCmd(); len(cmd) > 0 {
			if opts.dryRun {
				fmt.Printf("  [dry-run] %s: would run %s\n", h.Label, strings.Join(cmd, " "))
			} else if err := exec.Command(cmd[0], cmd[1:]...).Run(); err != nil {
				fmt.Printf("  [warn] %s: %s failed: %v\n", h.Label, strings.Join(cmd, " "), err)
			} else {
				fmt.Printf("  [ok] %s — installed with its own plugin manager\n", h.Label)
			}
		} else {
			fmt.Printf("  [skip] %s: no install route\n", h.Label)
			continue
		}
		if !opts.dryRun {
			if h.ID == "opencode" {
				EnsureOpencodeEntry(h, false)
			}
			if h.ID == "omp" && sourceErr == nil {
				registerOmpSkills(source, false)
			}
			if !opts.noMcp {
				if file, changed := mcpconfig.Ensure(h); changed {
					fmt.Printf("  [write] %s MCP entry in %s\n", h.Label, file)
				}
			}
			writeDefaults(h.ID, opts)
			activity.Record("agent", "Installed Tersio", h.Label, true)
		}
	}
	installBinaries(opts)
	if !opts.dryRun {
		fmt.Println("Done — restart the host to load the new tree.")
	}
	return 0
}

// removeCopiedPonytail drops the local ponytail package dir and its settings.json
// packages entry for pi/pig, unless --keep-ponytail was given.
func removeCopiedPonytail(h hosts.Host, dryRun bool) {
	agentDir := h.AgentDir()
	target := filepath.Join(agentDir, "ponytail")
	settingsPath := filepath.Join(agentDir, "settings.json")
	if raw, err := os.ReadFile(settingsPath); err == nil {
		var data map[string]any
		if json.Unmarshal(raw, &data) == nil {
			if pkgs, ok := data["packages"].([]any); ok {
				kept := pkgs[:0]
				for _, p := range pkgs {
					if s, ok := p.(string); !ok || s != target {
						kept = append(kept, p)
					}
				}
				if len(kept) != len(pkgs) {
					if dryRun {
						fmt.Printf("  [dry-run] would drop the local ponytail entry from %s\n", settingsPath)
					} else {
						data["packages"] = kept
						body, _ := json.MarshalIndent(data, "", "  ")
						_ = os.WriteFile(settingsPath, append(body, '\n'), 0o644)
					}
				}
			}
		}
	}
	if dryRun {
		fmt.Printf("  [dry-run] would remove %s\n", target)
		return
	}
	if err := os.RemoveAll(target); err == nil {
		fmt.Printf("  [rm] %s\n", target)
	}
}

// clearSessionDefaults drops this host's settings section; the file itself goes
// only when no host sections or other keys remain.
func clearSessionDefaults(hostID string, dryRun bool) {
	settings := config.Load()
	sections, _ := settings["hosts"].(map[string]any)
	if sections == nil {
		return
	}
	if _, ok := sections[hostID]; !ok {
		return
	}
	if dryRun {
		fmt.Printf("  [dry-run] would clear the %s session defaults\n", hostID)
		return
	}
	delete(sections, hostID)
	rest := 0
	for key := range settings {
		if key != "hosts" {
			rest++
		}
	}
	if len(sections) == 0 && rest == 0 {
		_ = os.Remove(config.SettingsFile())
		return
	}
	_ = settings.Save()
}

// RunUninstall is the tersio uninstall command.
func RunUninstall(args []string) int {
	opts, err := parse(args)
	if err != nil {
		fmt.Println("[fail] " + err.Error())
		return 1
	}
	if opts.binaries || opts.binary != "" {
		return uninstallBinaries(opts)
	}
	list := targets(opts)
	if len(list) == 0 {
		fmt.Println("[skip] no agent host is installed")
		return 0
	}
	for _, h := range list {
		if ui.TTY() && !opts.yes && !opts.dryRun && !ui.ConfirmDestructive("Remove Tersio from "+h.Label+"?") {
			continue
		}
		if h.ExtensionsDir() != "" {
			if opts.dryRun {
				fmt.Printf("  [dry-run] %s: would remove %d files from %s\n", h.Label, len(tree.FilesFor(h.ID)), h.ExtensionsDir())
			} else if removed, err := tree.Remove(h, false); err != nil {
				fmt.Printf("  [fail] %s: %v\n", h.Label, err)
				return 1
			} else {
				fmt.Printf("  [rm] %s — %d files removed\n", h.Label, len(removed))
			}
		} else if cmd := h.RemoveCmd(); len(cmd) > 0 {
			if opts.dryRun {
				fmt.Printf("  [dry-run] %s: would run %s\n", h.Label, strings.Join(cmd, " "))
			} else if err := exec.Command(cmd[0], cmd[1:]...).Run(); err != nil {
				fmt.Printf("  [warn] %s: %s failed: %v\n", h.Label, strings.Join(cmd, " "), err)
			} else {
				fmt.Printf("  [rm] %s — removed with its own plugin manager\n", h.Label)
			}
		}
		if !opts.dryRun {
			if file, changed := mcpconfig.Remove(h); changed {
				fmt.Printf("  [rm] %s MCP entry in %s\n", h.Label, file)
			}
			activity.Record("agent", "Uninstalled Tersio", h.Label, true)
		}
		if h.ID == "pi" || h.ID == "pig" {
			if !opts.keepPonytail {
				removeCopiedPonytail(h, opts.dryRun)
			}
			if opts.removeRtk {
				wiring := filepath.Join(h.AgentDir(), "extensions", "rtk.ts")
				if opts.dryRun {
					fmt.Printf("  [dry-run] would remove %s\n", wiring)
				} else if err := os.Remove(wiring); err == nil {
					fmt.Printf("  [rm] %s\n", wiring)
				}
			}
		}
		clearSessionDefaults(h.ID, opts.dryRun)
	}
	return 0
}
