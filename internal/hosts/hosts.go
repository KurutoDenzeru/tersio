// Package hosts knows where each agent keeps its config, its binary, and its extensions.
package hosts

import (
	"os"
	"os/exec"
	"path/filepath"
)

// Host is one agent Tersio can wire.
type Host struct {
	ID       string
	Label    string
	Bin      string
	AgentDir func() string
}

// ExtensionsDir is the directory the agent loads extensions from, or "" when the host
// keeps no extension tree (omp and opencode load a plugin, codex and claude keep hooks).
func (h Host) ExtensionsDir() string {
	if h.AgentDir == nil {
		return ""
	}
	switch h.ID {
	case "pi", "pig":
		return filepath.Join(h.AgentDir(), "extensions")
	case "opencode":
		return filepath.Join(h.AgentDir(), "plugins", "tersio")
	default:
		return ""
	}
}

func home() string {
	dir, err := os.UserHomeDir()
	if err != nil {
		return "."
	}
	return dir
}

func envDir(name string, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

// All lists every host Tersio knows, in the order the doctor prints them.
var All = []Host{
	{ID: "omp", Label: "Oh My Pi", Bin: "omp", AgentDir: func() string {
		return envDir("OMP_AGENT_DIR", filepath.Join(home(), ".omp", "agent"))
	}},
	{ID: "pi", Label: "Pi", Bin: "pi", AgentDir: func() string {
		if os.Getenv("PI_CODING_AGENT") == "true" {
			if dir := os.Getenv("PI_CODING_AGENT_DIR"); dir != "" {
				return dir
			}
		}
		return filepath.Join(home(), ".pi", "agent")
	}},
	{ID: "opencode", Label: "OpenCode", Bin: "opencode", AgentDir: func() string {
		return envDir("XDG_CONFIG_HOME", filepath.Join(home(), ".config")) + string(os.PathSeparator) + "opencode"
	}},
	{ID: "pig", Label: "Pi-in-go", Bin: "pig", AgentDir: func() string {
		if os.Getenv("PIG_USE_PI_DIRS") == "1" {
			return filepath.Join(home(), ".pi", "agent")
		}
		if dir := os.Getenv("PIG_CODING_AGENT_DIR"); dir != "" {
			return dir
		}
		if dir := os.Getenv("PIG_HOME"); dir != "" {
			return filepath.Join(dir, "agent")
		}
		if xdg := os.Getenv("XDG_CONFIG_HOME"); xdg != "" {
			return filepath.Join(xdg, "pig", "agent")
		}
		return filepath.Join(home(), ".pig", "agent")
	}},
	{ID: "dsh", Label: "DeepSeek Harness", Bin: "dsh", AgentDir: func() string {
		return envDir("DSH_HOME", filepath.Join(home(), ".dsh"))
	}},
	{ID: "codex", Label: "Codex", Bin: "codex", AgentDir: func() string {
		return envDir("CODEX_HOME", filepath.Join(home(), ".codex"))
	}},
	{ID: "claude", Label: "Claude Code", Bin: "claude", AgentDir: func() string {
		return envDir("CLAUDE_CONFIG_DIR", filepath.Join(home(), ".claude"))
	}},
}

// Find returns one host by id.
func Find(id string) (Host, bool) {
	for _, h := range All {
		if h.ID == id {
			return h, true
		}
	}
	return Host{}, false
}

// InstallCmd is the host's own plugin command, for hosts that load a package instead of a tree.
func (h Host) InstallCmd() []string {
	switch h.ID {
	case "omp":
		return []string{"omp", "plugin", "install", "@krtclcdy/tersio"}
	case "dsh":
		return []string{"dsh", "plugin", "--profile", "web", "add", "@krtclcdy/tersio"}
	case "codex":
		return []string{"codex", "plugin", "marketplace", "add", "KurutoDenzeru/tersio"}
	case "claude":
		return []string{"claude", "plugin", "install", "tersio@tersio", "--scope", "user"}
	}
	return nil
}

// RemoveCmd is the host's own plugin removal command.
func (h Host) RemoveCmd() []string {
	switch h.ID {
	case "omp":
		return []string{"omp", "plugin", "uninstall", "@krtclcdy/tersio"}
	case "dsh":
		return []string{"dsh", "plugin", "--profile", "web", "remove", "@krtclcdy/tersio"}
	case "codex":
		return []string{"codex", "plugin", "remove", "tersio@tersio"}
	case "claude":
		return []string{"claude", "plugin", "uninstall", "tersio@tersio"}
	}
	return nil
}

// Installed reports whether the host binary is on PATH.
func (h Host) Installed() bool {
	_, err := exec.LookPath(h.Bin)
	return err == nil
}

// InstalledHosts lists every host whose binary is on PATH.
func InstalledHosts() []Host {
	var out []Host
	for _, h := range All {
		if h.Installed() {
			out = append(out, h)
		}
	}
	return out
}
