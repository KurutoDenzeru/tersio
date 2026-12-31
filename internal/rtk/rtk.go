// Package rtk binds RTK's own hook for hosts that keep one, and drops the hook Tersio replaces.
package rtk

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"

	"github.com/KurutoDenzeru/tersio/internal/hosts"
)

// Wire binds RTK for one host: rtk's own init for pi and claude, a removed hook for omp and opencode.
func Wire(h hosts.Host) string {
	switch h.ID {
	case "pi", "pig", "claude":
		if _, err := exec.LookPath("rtk"); err != nil {
			return "  [warn] rtk is not installed"
		}
		agent := h.ID
		if h.ID == "pig" {
			// rtk has no PiG agent; PiG loads Pi's hook.
			agent = "pi"
		}
		if err := exec.Command("rtk", "init", "-g", "--agent", agent).Run(); err != nil {
			return fmt.Sprintf("  [warn] rtk init --agent %s failed: %v", agent, err)
		}
		return fmt.Sprintf("  [ok] rtk bound to %s", h.Label)
	case "omp", "opencode":
		hook := filepath.Join(h.AgentDir(), "extensions", "rtk.ts")
		raw, err := os.ReadFile(hook)
		if err != nil {
			return fmt.Sprintf("  [ok] %s: no generated rtk hook", h.Label)
		}
		if string(raw) != "" && (contains(string(raw), "RTK Pi extension") && contains(string(raw), "rtk rewrite")) {
			_ = os.Remove(hook)
			return fmt.Sprintf("  [rm] %s: removed the generated rtk hook (Tersio's own replaces it)", h.Label)
		}
		return fmt.Sprintf("  [skip] %s: hand-written rtk hook kept", h.Label)
	}
	return fmt.Sprintf("  [skip] %s: no rtk wiring", h.Label)
}

func contains(text, part string) bool {
	for i := 0; i+len(part) <= len(text); i++ {
		if text[i:i+len(part)] == part {
			return true
		}
	}
	return false
}

// WireAll binds RTK for every installed host.
func WireAll() string {
	out := ""
	for _, h := range hosts.InstalledHosts() {
		out += Wire(h) + "\n"
	}
	return out
}
