// Package doctor checks hosts, extension trees, binaries, and the settings store.
package doctor

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/KurutoDenzeru/tersio/internal/activity"
	"github.com/KurutoDenzeru/tersio/internal/codegraph"
	"github.com/KurutoDenzeru/tersio/internal/config"
	"github.com/KurutoDenzeru/tersio/internal/hosts"
	"github.com/KurutoDenzeru/tersio/internal/install"
	"github.com/KurutoDenzeru/tersio/internal/mcpconfig"
	"github.com/KurutoDenzeru/tersio/internal/rtk"
	"github.com/KurutoDenzeru/tersio/internal/tokenfold"
	"github.com/KurutoDenzeru/tersio/internal/tree"
	"github.com/KurutoDenzeru/tersio/internal/ui"
	"github.com/KurutoDenzeru/tersio/internal/update"
)

// fixScopes are the scopes `tersio doctor --fix <scope>` accepts.
var fixScopes = []string{"extensions", "registrations", "rtk", "ponytail", "cli", "service", "tokenfold", "mcp"}

// Scopes lists the repair scopes for the TUI picker.
func Scopes() []string { return fixScopes }

// fixTrees rewrites the extension tree of every installed host that has one.
func fixTrees(dryRun bool) {
	source, err := tree.SourceDir()
	if err != nil {
		fmt.Println("  [fail] " + err.Error())
		return
	}
	for _, h := range hosts.InstalledHosts() {
		if h.ExtensionsDir() == "" {
			continue
		}
		if dryRun {
			fmt.Printf("  [dry-run] %s: would rewrite %d tree files\n", h.Label, len(tree.FilesFor(h.ID)))
			continue
		}
		if _, err := tree.Install(h, source, false); err != nil {
			fmt.Printf("  [fail] %s: %v\n", h.Label, err)
			continue
		}
		fmt.Printf("  [write] %s — tree repaired\n", h.Label)
	}
}

func fixMCP(dryRun bool) {
	for _, h := range hosts.InstalledHosts() {
		if mcpconfig.File(h) == "" {
			continue
		}
		if dryRun {
			fmt.Printf("  [dry-run] %s: would write the Tersio MCP entry\n", h.Label)
			continue
		}
		if file, changed := mcpconfig.Ensure(h); changed {
			fmt.Printf("  [write] %s MCP entry in %s\n", h.Label, file)
		} else {
			fmt.Printf("  [ok] %s MCP entry already present\n", h.Label)
		}
	}
}

func fixRTK(dryRun bool) {
	if dryRun {
		fmt.Println("  [dry-run] would bind RTK for every installed host")
		return
	}
	fmt.Print(rtk.WireAll())
}

func fixTokenfold() {
	for _, h := range hosts.InstalledHosts() {
		if tokenfold.Status(h) {
			fmt.Printf("  [ok] %s: routed through Tokenfold\n", h.Label)
		} else {
			fmt.Printf("  —  %s: not routed (run: tersio tokenfold on --host %s)\n", h.Label, h.ID)
		}
	}
}

func fixRegistrations(dryRun bool) {
	for _, h := range hosts.InstalledHosts() {
		if h.ID == "opencode" {
			install.EnsureOpencodeEntry(h, dryRun)
			continue
		}
		if mcpconfig.File(h) == "" {
			continue
		}
		if dryRun {
			fmt.Printf("  [dry-run] %s: would write the Tersio MCP entry\n", h.Label)
			continue
		}
		if file, changed := mcpconfig.Ensure(h); changed {
			fmt.Printf("  [write] %s MCP entry in %s\n", h.Label, file)
		}
	}
}

func fixPonytail(dryRun bool) { fixTrees(dryRun) }

func fixService(dryRun bool) {
	if dryRun {
		fmt.Println("  [dry-run] would restart the OpenCode service")
		return
	}
	if _, err := exec.LookPath("opencode"); err != nil {
		fmt.Println("  —  opencode not found; nothing to repair")
		return
	}
	out, _ := exec.Command("opencode", "service", "status").Output()
	status := strings.ToLower(strings.TrimSpace(string(out)))
	if status == "running" || strings.HasPrefix(status, "http://") || strings.HasPrefix(status, "https://") {
		fmt.Println("  [ok] OpenCode service is running")
		return
	}
	if pids, err := exec.Command("pgrep", "-f", "opencode serve --service").Output(); err == nil {
		for _, pid := range strings.Fields(string(pids)) {
			if exec.Command("kill", pid).Run() == nil {
				fmt.Printf("  [ok] stopped orphaned serve process (pid %s)\n", pid)
			}
		}
	}
	if err := exec.Command("opencode", "service", "start").Run(); err != nil {
		fmt.Printf("  [fail] opencode service start failed: %v\n", err)
	} else {
		fmt.Println("  [ok] OpenCode service started")
	}
}

func fixCLI(version string) {
	latest := update.Latest()
	if latest == "" {
		fmt.Println("  —  could not read the latest release")
		return
	}
	if update.Newer(latest, version) {
		if installed, err := update.Apply(); err != nil {
			fmt.Println("  [fail] " + err.Error())
		} else {
			fmt.Printf("  [ok] tersio %s installed\n", installed)
		}
	} else {
		fmt.Printf("  ✅ tersio %s is up to date\n", version)
	}
}

// runFix applies one scope, or every scope for "all".
func runFix(scope string, dryRun bool, version string) {
	switch scope {
	case "extensions":
		fixTrees(dryRun)
	case "registrations":
		fixRegistrations(dryRun)
	case "mcp":
		fixMCP(dryRun)
	case "rtk":
		fixRTK(dryRun)
	case "ponytail":
		fixPonytail(dryRun)
	case "service":
		fixService(dryRun)
	case "tokenfold":
		if !dryRun {
			fixTokenfold()
		}
	case "cli":
		if !dryRun {
			fixCLI(version)
		}
	case "all":
		fixTrees(dryRun)
		fixRegistrations(dryRun)
		fixRTK(dryRun)
		fixPonytail(dryRun)
		if !dryRun {
			fixTokenfold()
			fixCLI(version)
			fixService(false)
		}
	}
}

// parseFix reads --fix, --fix=<scope>, and --fix <scope>. The second return is
// true when --fix was given at all; an empty scope means all.
func parseFix(args []string) (scope string, given bool, dryRun bool, err error) {
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--dry-run":
			dryRun = true
		case a == "--fix":
			given = true
			if i+1 < len(args) && !strings.HasPrefix(args[i+1], "-") {
				scope = strings.ToLower(args[i+1])
				i++
			}
		case strings.HasPrefix(a, "--fix="):
			given = true
			scope = strings.ToLower(strings.TrimPrefix(a, "--fix="))
		}
	}
	if given && scope != "" && scope != "all" && !contains(fixScopes, scope) {
		return "", true, dryRun, fmt.Errorf("Invalid --fix scope: %s. Valid: %s, all", scope, strings.Join(fixScopes, ", "))
	}
	return scope, given, dryRun, nil
}

func contains(list []string, value string) bool {
	for _, item := range list {
		if item == value {
			return true
		}
	}
	return false
}

// findAddon looks for an add-on on PATH, then in Tersio's own bundle directory.
func findAddon(name string) string {
	if path, err := exec.LookPath(name); err == nil {
		return path
	}
	if name != "tokenfold" {
		return ""
	}
	matches, err := filepath.Glob(filepath.Join(config.Home(), "tokenfold", "bundles", "*", "tokenfold"))
	if err == nil && len(matches) > 0 {
		return matches[0]
	}
	return ""
}

// Run prints the doctor report. With --fix it repairs the named scope (or every
// scope) first. It returns 0 when nothing is missing, 1 otherwise.
func Run(args []string, version string) int { return Report(args, version, true) }

// Report is Run with interactive prompts under the caller's control, so the TUI
// can collect answers itself instead of opening a nested prompt.
func Report(args []string, version string, interactive bool) int {
	scope, given, dryRun, err := parseFix(args)
	if err != nil {
		fmt.Println("[fail] " + err.Error())
		return 1
	}
	if given {
		if scope == "" && interactive && ui.TTY() {
			choices := []ui.Choice{{Value: "all", Label: "All scopes"}}
			for _, name := range fixScopes {
				choices = append(choices, ui.Choice{Value: name, Label: name})
			}
			if res := ui.Select("Doctor — what should I repair?", choices, "all"); res.Status == "selected" {
				scope = res.Value
			}
		}
		if dryRun {
			target := scope
			if target == "" {
				target = "all scopes"
			}
			fmt.Printf("\n  [dry-run] would repair %s — no changes written\n", target)
		}
		runFix(scope, dryRun, version)
	}
	fmt.Println("\n=== Tersio Doctor ===")
	warnings := 0

	fmt.Println("\nHosts")
	for _, h := range hosts.All {
		if h.Installed() {
			fmt.Printf("  ✅ %s: installed (%s)\n", h.Label, h.Bin)
		} else {
			fmt.Printf("  —  %s: not installed\n", h.Label)
		}
	}

	fmt.Println("\nTrees")
	source, err := tree.SourceDir()
	for _, h := range hosts.InstalledHosts() {
		if h.ExtensionsDir() == "" {
			continue
		}
		missing := tree.Missing(h)
		if len(missing) == len(tree.FilesFor(h.ID)) {
			fmt.Printf("  —  %s tree: not installed\n", h.Label)
			continue
		}
		if len(missing) > 0 {
			fmt.Printf("  ⚠️  %s tree: %d missing (%s)\n", h.Label, len(missing), tree.Summary(missing))
			warnings++
			continue
		}
		if err == nil {
			if stale := tree.Stale(h, source); len(stale) > 0 {
				fmt.Printf("  ⚠️  %s tree: %d stale (%s)\n", h.Label, len(stale), tree.Summary(stale))
				warnings++
				continue
			}
		}
		fmt.Printf("  ✅ %s tree: ok %d files\n", h.Label, len(tree.FilesFor(h.ID)))
	}

	fmt.Println("\nAdd-ons")
	for _, name := range []string{"rtk", "tokenfold"} {
		if path := findAddon(name); path != "" {
			fmt.Printf("  ✅ %s: %s\n", name, path)
		} else {
			fmt.Printf("  —  %s: not installed\n", name)
		}
	}
	if installed, ver := codegraph.Status(); installed {
		if path := codegraph.BinaryPath(); path != "" {
			fmt.Printf("  ✅ codegraph: %s (%s)\n", ver, path)
		} else {
			fmt.Printf("  ✅ codegraph: %s\n", ver)
		}
	} else {
		fmt.Printf("  —  codegraph: not installed — run: tersio codegraph install\n")
	}

	fmt.Println("\nSettings")
	if _, err := os.Stat(config.SettingsFile()); err == nil {
		fmt.Printf("  ✅ %s\n", config.SettingsFile())
	} else {
		fmt.Printf("  —  %s: not written yet\n", config.SettingsFile())
	}

	status := "ok"
	if warnings > 0 {
		status = fmt.Sprintf("%d warnings", warnings)
	}
	fmt.Printf("\n  Summary: %s\n", status)
	activity.Record("doctor", "Ran doctor", status, warnings == 0)
	if warnings > 0 {
		if !given {
			// Offer interactive repair if running in a terminal.
			if interactive && ui.TTY() {
				result := ui.Confirm("Repair found issues?", false)
				if result.Status == "confirmed" && result.Value {
					fmt.Println("  Running repairs…")
					runFix("all", false, version)
					return Report(args, version, false)
				}
			}
			fmt.Println("  Run `tersio doctor --fix` to repair the issues above.")
		}
		return 1
	}
	return 0
}
