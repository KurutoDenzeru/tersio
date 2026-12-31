// Package mcpconfig writes and removes Tersio's MCP server entry in each agent's config.
package mcpconfig

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/KurutoDenzeru/tersio/internal/hosts"
)

// File is the MCP config file for a host, or "" when the host keeps none.
func File(h hosts.Host) string {
	switch h.ID {
	case "omp", "pi", "pig":
		return filepath.Join(h.AgentDir(), "mcp.json")
	case "opencode":
		return filepath.Join(h.AgentDir(), "opencode.json")
	}
	return ""
}

// Ensure writes the Tersio server entry into the host's MCP config. It returns the file changed.
func Ensure(h hosts.Host) (string, bool) {
	file := File(h)
	if file == "" {
		return "", false
	}
	data := readJSON(file)
	key := "mcpServers"
	if h.ID == "opencode" {
		key = "mcp"
	}
	servers, _ := data[key].(map[string]any)
	if servers == nil {
		servers = map[string]any{}
	}
	if _, ok := servers["tersio"]; ok {
		return file, false
	}
	entry := map[string]any{"command": "tersio", "args": []string{"mcp"}, "enabled": true}
	if h.ID == "opencode" {
		entry = map[string]any{"type": "local", "command": []string{"tersio", "mcp"}, "enabled": true}
	}
	servers["tersio"] = entry
	data[key] = servers
	if err := writeJSON(file, data); err != nil {
		return file, false
	}
	return file, true
}

// Remove drops the Tersio server entry from the host's MCP config.
func Remove(h hosts.Host) (string, bool) {
	file := File(h)
	if file == "" {
		return "", false
	}
	data := readJSON(file)
	key := "mcpServers"
	if h.ID == "opencode" {
		key = "mcp"
	}
	servers, _ := data[key].(map[string]any)
	if servers == nil {
		return file, false
	}
	if _, ok := servers["tersio"]; !ok {
		return file, false
	}
	delete(servers, "tersio")
	data[key] = servers
	if err := writeJSON(file, data); err != nil {
		return file, false
	}
	return file, true
}

// Present reports whether the host already carries the Tersio MCP entry.
func Present(h hosts.Host) bool {
	file := File(h)
	if file == "" {
		return false
	}
	data := readJSON(file)
	key := "mcpServers"
	if h.ID == "opencode" {
		key = "mcp"
	}
	servers, _ := data[key].(map[string]any)
	if servers == nil {
		return false
	}
	_, ok := servers["tersio"]
	return ok
}

func readJSON(file string) map[string]any {
	raw, err := os.ReadFile(file)
	if err != nil {
		return map[string]any{}
	}
	text := strings.TrimSpace(string(raw))
	if text == "" {
		return map[string]any{}
	}
	out := map[string]any{}
	if err := json.Unmarshal([]byte(text), &out); err != nil || out == nil {
		return map[string]any{}
	}
	return out
}

func writeJSON(file string, data map[string]any) error {
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		return err
	}
	body, err := json.MarshalIndent(data, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(file, append(body, '\n'), 0o644)
}
