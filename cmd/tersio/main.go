// Command tersio is the Go CLI: one static binary, no Node runtime.
package main

import (
	"fmt"
	"os"
	"strings"

	"github.com/KurutoDenzeru/tersio/internal/backup"
	"github.com/KurutoDenzeru/tersio/internal/codegraph"
	"github.com/KurutoDenzeru/tersio/internal/codexhook"
	"github.com/KurutoDenzeru/tersio/internal/dashboard"
	"github.com/KurutoDenzeru/tersio/internal/doctor"
	"github.com/KurutoDenzeru/tersio/internal/hosts"
	"github.com/KurutoDenzeru/tersio/internal/install"
	"github.com/KurutoDenzeru/tersio/internal/litellm"
	"github.com/KurutoDenzeru/tersio/internal/mcp"
	"github.com/KurutoDenzeru/tersio/internal/modes"
	"github.com/KurutoDenzeru/tersio/internal/rtk"
	"github.com/KurutoDenzeru/tersio/internal/tokenfold"
	"github.com/KurutoDenzeru/tersio/internal/tui"
	"github.com/KurutoDenzeru/tersio/internal/ui"
	"github.com/KurutoDenzeru/tersio/internal/update"
	usagepkg "github.com/KurutoDenzeru/tersio/internal/usage"
)

// version defaults to the package.json release and is stamped at build time: -ldflags "-X main.version=1.2.3".
var version = "2.25.31"

func usage() {
	fmt.Print("tersio — token saver and usage tracker\n\n" +
		"Usage:\n" +
		"  tersio [command] [flags]\n\n" +
		"Commands:\n" +
		"  install       Set up Tersio for the installed agents\n" +
		"  uninstall     Remove Tersio from installed agents (--binaries removes add-on bundles)\n" +
		"  update        Check for updates (--apply CLI, --addons add-ons)\n" +
		"  doctor        Verify the install (--fix repairs trees)\n" +
		"  modes         Read or set session defaults\n" +
		"  tokenfold     Route a host through Tokenfold: on|off|status\n" +
		"  litellm       Who compresses litellm models (status, policy, init, enable, start, stop, disable)\n" +
		"  rtk           Bind RTK's own hook per host\n" +
		"  codegraph     Index and query the codebase (status, init, sync, explore <symbol>)\n" +
		"  backup        Snapshot the usage database: list|create|restore|delete\n" +
		"  sync          Read new agent sessions into the usage database\n" +
		"  dashboard     Serve the dashboard and its API\n" +
		"  mcp           Serve the MCP tools on stdio\n" +
		"  version       Print version\n" +
		"  help          This table\n\n" +
		"Flags:\n" +
		"  --dry-run     Preview without writing\n" +
		"  --yes, -y     Answer yes to prompts\n" +
		"  --verbose     Print more detail\n" +
		"  --host <a>    Limit the run to one agent\n")
}

func has(args []string, names ...string) bool {
	for _, a := range args {
		for _, n := range names {
			if a == n {
				return true
			}
		}
	}
	return false
}

func runTokenfold(args []string) int {
	hostID := ""
	action := "status"
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--host":
			if i+1 < len(args) {
				hostID = args[i+1]
				i++
			}
		case "on", "off", "status":
			action = args[i]
		}
	}
	list := hosts.InstalledHosts()
	if hostID != "" {
		h, ok := hosts.Find(hostID)
		if !ok {
			fmt.Println("[fail] unknown host: " + hostID)
			return 1
		}
		list = []hosts.Host{h}
	}
	for _, h := range list {
		if action == "status" {
			state := "not routed"
			if tokenfold.Status(h) {
				state = "routed"
			}
			fmt.Printf("  %s: %s\n", h.Label, state)
			continue
		}
		ok, detail := tokenfold.Route(h, action == "on")
		mark := "ok"
		if !ok {
			mark = "warn"
		}
		fmt.Printf("  [%s] %s\n", mark, detail)
	}
	return 0
}

func runBackup(args []string) int {
	action := "list"
	if len(args) > 0 {
		action = args[0]
	}
	switch action {
	case "list":
		for _, name := range backup.List() {
			fmt.Println(name)
		}
	case "create":
		name, err := backup.Create()
		if err != nil {
			fmt.Println("[fail] " + err.Error())
			return 1
		}
		fmt.Println("[ok] " + name)
	case "restore", "delete":
		if len(args) < 2 {
			fmt.Println("[fail] backup " + action + " needs a snapshot name")
			return 1
		}
		ok := backup.Restore(args[1])
		if action == "delete" {
			ok = backup.Delete(args[1])
		}
		if !ok {
			fmt.Println("[fail] snapshot not found")
			return 1
		}
		fmt.Println("[ok] " + action + "d " + args[1])
	default:
		fmt.Println("[fail] backup takes list, create, restore, or delete")
		return 1
	}
	return 0
}

func shouldPromptUpdate(args []string, command string) bool {
	if !ui.TTY() || has(args, "--dry-run", "--yes", "-y", "--version", "-v", "--help", "-h") {
		return false
	}
	switch command {
	case "", "version", "help", "update", "mcp", "codex-hook", "dashboard":
		return false
	}
	return true
}

func main() {
	args := os.Args[1:]
	if has(args, "--version", "-v") {
		fmt.Println(version)
		return
	}
	if has(args, "--help", "-h") {
		usage()
		return
	}
	if has(args, "--doctor") {
		os.Exit(doctor.Run(args, version))
	}
	if has(args, "--upstream") {
		fmt.Println("[fail] tersio upstream is not ported to the Go CLI yet")
		os.Exit(1)
	}
	command := ""
	for _, a := range args {
		if !strings.HasPrefix(a, "-") {
			command = a
			break
		}
	}
	rest := func() []string {
		for i, a := range args {
			if a == command {
				return args[i+1:]
			}
		}
		return nil
	}
	if shouldPromptUpdate(args, command) {
		update.PromptIfNewer(version)
	}
	switch command {
	case "upstream":
		fmt.Println("[fail] tersio upstream is not ported to the Go CLI yet")
		os.Exit(1)
	case "version":
		fmt.Println(version)
	case "help":
		usage()
	case "modes":
		os.Exit(modes.Run(rest()))
	case "doctor":
		os.Exit(doctor.Run(rest(), version))
	case "install":
		os.Exit(install.Run(rest()))
	case "uninstall":
		os.Exit(install.RunUninstall(rest()))
	case "update":
		os.Exit(update.Run(rest(), version))
	case "tokenfold":
		os.Exit(runTokenfold(rest()))
	case "litellm":
		os.Exit(litellm.Run(rest()))
	case "rtk":
		fmt.Print(rtk.WireAll())
	case "codex-hook":
		event := ""
		if len(rest()) > 0 {
			event = rest()[0]
		}
		os.Exit(codexhook.Run(event))
	case "codegraph":
		if len(rest()) > 0 && rest()[0] == "install" {
			installed, err := codegraph.Install()
			if err != nil {
				fmt.Println("[fail] " + err.Error())
				os.Exit(1)
			}
			fmt.Printf("  [ok] codegraph %s installed\n", installed)
			return
		}
		os.Exit(codegraph.Run(rest()))
	case "backup":
		os.Exit(runBackup(rest()))
	case "sync":
		fmt.Printf("  [ok] %d new rows\n", usagepkg.Sync())
	case "dashboard":
		os.Exit(dashboard.Run(rest(), version))
	case "mcp":
		os.Exit(mcp.Run(rest(), version))
	case "":
		if ui.TTY() && !has(args, "--dry-run") {
			os.Exit(tui.Run(version))
		}
		ui.PrintWelcome(version, has(args, "--dry-run"))
		usage()
	default:
		fmt.Fprintf(os.Stderr, "[fail] Unknown command: %s\n\n", command)
		usage()
		os.Exit(1)
	}
}
