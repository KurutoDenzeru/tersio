// Package mcp serves the Model Context Protocol on stdio: newline-delimited JSON-RPC.
package mcp

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/KurutoDenzeru/tersio/internal/config"
	"github.com/KurutoDenzeru/tersio/internal/dashboard"
	"github.com/KurutoDenzeru/tersio/internal/hosts"
	"github.com/KurutoDenzeru/tersio/internal/usage"
)

// tailLines returns the last n lines of a file, or a note when it cannot be read.
func tailLines(path string, n int) string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return "no file at " + path
	}
	lines := strings.Split(strings.TrimRight(string(raw), "\n"), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}

type request struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params"`
}

type response struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   any             `json:"error,omitempty"`
}

var tools = []map[string]any{
	{
		"name":        "tersio_modes",
		"description": "Read the Tersio session defaults, or set one (combo, caveman, rtk, ponytail, tokenfold, codegraph, currency).",
		"inputSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"mode":  map[string]any{"type": "string"},
				"value": map[string]any{"type": "string"},
				"host":  map[string]any{"type": "string"},
			},
		},
	},
	{
		"name":        "tersio_hosts",
		"description": "List the agent hosts Tersio knows and whether each is installed.",
		"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
	},
	{
		"name":        "tersio_stats",
		"description": "Summarize token usage and cost from the shared usage database for a range (1h, 24h, 7d, 30d, 90d, all).",
		"inputSchema": map[string]any{
			"type":       "object",
			"properties": map[string]any{"range": map[string]any{"type": "string"}},
		},
	},
	{
		"name":        "tersio_activity",
		"description": "Show the last lines of the Tersio activity log.",
		"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
	},
	{
		"name":        "tersio_tokenfold",
		"description": "Report whether the Tokenfold proxy is running and which upstream it forwards to.",
		"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
	},
	{
		"name":        "tersio_codegraph",
		"description": "Report whether the CodeGraph bundle is installed.",
		"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
	},
	{
		"name":        "tersio_sessions",
		"description": "List the agent hosts that have recorded usage rows.",
		"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
	},
}

func modesText(args map[string]any) string {
	settings := config.Load()
	mode, _ := args["mode"].(string)
	value, _ := args["value"].(string)
	host, _ := args["host"].(string)
	if mode != "" && value != "" {
		settings.Set(mode, value, host)
		if err := settings.Save(); err != nil {
			return "could not save settings: " + err.Error()
		}
	}
	keys := []string{"comboDefault", "cavemanDefault", "rtkDefault", "ponytailDefault", "tokenfoldDefault", "codegraphDefault", "currency"}
	lines := make([]string, 0, len(keys))
	for _, key := range keys {
		value, _ := settings.Get(key, host)
		lines = append(lines, fmt.Sprintf("%s = %v", key, value))
	}
	return strings.Join(lines, "\n")
}

func hostsText() string {
	lines := make([]string, 0, len(hosts.All))
	for _, h := range hosts.All {
		state := "not installed"
		if h.Installed() {
			state = "installed"
		}
		lines = append(lines, fmt.Sprintf("%s (%s): %s", h.Label, h.ID, state))
	}
	return strings.Join(lines, "\n")
}

func callTool(name string, args map[string]any) string {
	switch name {
	case "tersio_modes":
		return modesText(args)
	case "tersio_hosts":
		return hostsText()
	case "tersio_stats":
		rangeKey, _ := args["range"].(string)
		if rangeKey == "" {
			rangeKey = "24h"
		}
		stats := usage.Agent(rangeKey)
		if stats == nil {
			return "no usage database at " + usage.DBPath()
		}
		overall, _ := stats["overall"].(map[string]any)
		return fmt.Sprintf("range %s: %v requests, $%.4f, %v input, %v output, %v cache read",
			rangeKey, overall["requests"], overall["costUsd"], overall["input"], overall["output"], overall["cacheRead"])
	case "tersio_activity":
		return tailLines(filepath.Join(config.Home(), "activity.jsonl"), 20)
	case "tersio_tokenfold":
		raw, err := os.ReadFile(filepath.Join(config.Home(), "tokenfold", "proxy.json"))
		if err != nil {
			return "no tokenfold proxy state: " + err.Error()
		}
		return string(raw)
	case "tersio_codegraph":
		if _, err := os.Stat(filepath.Join(config.Home(), "codegraph")); err != nil {
			return "codegraph bundle not installed"
		}
		return "codegraph bundle present at " + filepath.Join(config.Home(), "codegraph")
	case "tersio_sessions":
		names := usage.Hosts()
		if len(names) == 0 {
			return "no hosts recorded"
		}
		return strings.Join(names, "\n")
	default:
		return "unknown tool: " + name
	}
}

// startDashboard serves the dashboard on loopback alongside the MCP server, reusing a
// live one on the same port. --open opens the browser against whichever server answers.
func startDashboard(args []string, version string) {
	port := 3456
	if envPort, err := strconv.Atoi(os.Getenv("TERSIO_DASHBOARD_PORT")); err == nil && envPort > 0 {
		port = envPort
	}
	open := false
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--dashboard":
		case "--open":
			open = true
		case "--port":
			if i+1 < len(args) {
				if parsed, err := strconv.Atoi(args[i+1]); err == nil && parsed > 0 {
					port = parsed
				}
				i++
			}
		}
	}
	if !slicesContains(args, "--dashboard") {
		return
	}
	url := fmt.Sprintf("http://127.0.0.1:%d/", port)
	client := &http.Client{Timeout: 500 * time.Millisecond}
	live := false
	if response, err := client.Get(url + "api/build"); err == nil {
		var body struct {
			Service string `json:"service"`
		}
		if json.NewDecoder(response.Body).Decode(&body) == nil && body.Service == "tersio-dashboard" {
			live = true
		}
		response.Body.Close()
	}
	if live {
		if open {
			_ = dashboard.OpenBrowser(url)
		}
		return
	}
	go func() {
		if err := dashboard.Serve("127.0.0.1:"+strconv.Itoa(port), version); err != nil {
			fmt.Fprintf(os.Stderr, "[warn] MCP dashboard unavailable: %v\n", err)
		}
	}()
	if open {
		_ = dashboard.OpenBrowser(url)
	}
}

func slicesContains(args []string, want string) bool {
	for _, a := range args {
		if a == want {
			return true
		}
	}
	return false
}

// Run serves MCP on stdio until stdin closes. With --dashboard it also serves the
// dashboard on loopback (see startDashboard).
func Run(args []string, version string) int {
	startDashboard(args, version)
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	out := json.NewEncoder(os.Stdout)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var req request
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			continue
		}
		// A notification carries no id and takes no response.
		if len(req.ID) == 0 || string(req.ID) == "null" {
			continue
		}
		switch req.Method {
		case "initialize":
			_ = out.Encode(response{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{
				"protocolVersion": "2024-11-05",
				"capabilities":    map[string]any{"tools": map[string]any{}},
				"serverInfo":      map[string]any{"name": "tersio", "version": version},
			}})
		case "tools/list":
			_ = out.Encode(response{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{"tools": tools}})
		case "tools/call":
			var params struct {
				Name      string         `json:"name"`
				Arguments map[string]any `json:"arguments"`
			}
			_ = json.Unmarshal(req.Params, &params)
			text := callTool(params.Name, params.Arguments)
			_ = out.Encode(response{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{
				"content": []map[string]any{{"type": "text", "text": text}},
			}})
		default:
			_ = out.Encode(response{JSONRPC: "2.0", ID: req.ID, Error: map[string]any{"code": -32601, "message": "method not found"}})
		}
	}
	return 0
}
