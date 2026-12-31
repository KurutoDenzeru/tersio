// Package tokenfold points a host's provider endpoint at the local Tokenfold proxy and back.
package tokenfold

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/KurutoDenzeru/tersio/internal/config"
	"github.com/KurutoDenzeru/tersio/internal/hosts"
)

const ProxyURL = "http://127.0.0.1:8787"

type record struct {
	File     string `json:"file"`
	Provider string `json:"provider"`
	Original string `json:"original"`
	Written  string `json:"written"`
}

func routesFile() string { return filepath.Join(config.Home(), "tokenfold", "routes.json") }

func loadRecords() map[string]record {
	out := map[string]record{}
	raw, err := os.ReadFile(routesFile())
	if err != nil {
		return out
	}
	_ = json.Unmarshal(raw, &out)
	return out
}

func saveRecords(records map[string]record) error {
	if err := os.MkdirAll(filepath.Dir(routesFile()), 0o755); err != nil {
		return err
	}
	body, _ := json.MarshalIndent(records, "", "  ")
	return os.WriteFile(routesFile(), append(body, '\n'), 0o644)
}

// modelsFile is the provider config a host keeps its endpoints in.
func modelsFile(h hosts.Host) string {
	switch h.ID {
	case "pi", "pig":
		return filepath.Join(h.AgentDir(), "models.json")
	case "omp":
		return filepath.Join(h.AgentDir(), "models.yml")
	}
	return ""
}

func activeProvider(h hosts.Host) string {
	switch h.ID {
	case "pi", "pig":
		raw, err := os.ReadFile(filepath.Join(h.AgentDir(), "settings.json"))
		if err != nil {
			return ""
		}
		var settings struct {
			DefaultProvider string `json:"defaultProvider"`
			DefaultModel    string `json:"defaultModel"`
		}
		if json.Unmarshal(raw, &settings) != nil {
			return ""
		}
		if settings.DefaultProvider != "" {
			return settings.DefaultProvider
		}
		if i := strings.Index(settings.DefaultModel, "/"); i > 0 {
			return settings.DefaultModel[:i]
		}
	case "omp":
		raw, err := os.ReadFile(filepath.Join(h.AgentDir(), "config.yml"))
		if err != nil {
			return ""
		}
		for _, line := range strings.Split(string(raw), "\n") {
			trimmed := strings.TrimSpace(line)
			if strings.HasPrefix(trimmed, "default:") {
				value := strings.TrimSpace(strings.TrimPrefix(trimmed, "default:"))
				value = strings.Trim(value, "\"'")
				if i := strings.Index(value, "/"); i > 0 {
					return value[:i]
				}
			}
		}
	}
	return ""
}

// Status reports whether the host's active provider already points at the proxy.
func Status(h hosts.Host) bool {
	file := modelsFile(h)
	provider := activeProvider(h)
	if file == "" || provider == "" {
		return false
	}
	raw, err := os.ReadFile(file)
	if err != nil {
		return false
	}
	return strings.Contains(string(raw), ProxyURL)
}

// Route points the host's active provider at the proxy, or restores the recorded endpoint.
func Route(h hosts.Host, on bool) (bool, string) {
	file := modelsFile(h)
	provider := activeProvider(h)
	if file == "" || provider == "" {
		return false, "no active provider endpoint found for " + h.ID
	}
	records := loadRecords()
	if !on {
		rec, ok := records[h.ID]
		if !ok {
			return false, h.ID + ": no Tersio route recorded"
		}
		if err := rewrite(file, h.ID, rec.Provider, rec.Original); err != nil {
			return false, err.Error()
		}
		delete(records, h.ID)
		_ = saveRecords(records)
		return true, h.ID + ": endpoint restored"
	}
	if strings.HasPrefix(h.ID, "pi") || h.ID == "pig" {
		original, err := jsonProviderURL(file, provider)
		if err != nil {
			return false, err.Error()
		}
		if strings.Contains(original, ProxyURL) {
			return true, h.ID + " already reaches Tokenfold"
		}
		written := ProxyURL + "/v1"
		if err := rewrite(file, h.ID, provider, written); err != nil {
			return false, err.Error()
		}
		records[h.ID] = record{File: file, Provider: provider, Original: original, Written: written}
		_ = saveRecords(records)
		return true, h.ID + ": provider " + provider + " routed through Tokenfold"
	}
	// OMP keeps its provider block in YAML: rewrite the baseUrl line under the provider.
	original, err := yamlProviderURL(file, provider)
	if err != nil {
		return false, err.Error()
	}
	written := ProxyURL + "/v1"
	if err := rewriteYAML(file, provider, written); err != nil {
		return false, err.Error()
	}
	records[h.ID] = record{File: file, Provider: provider, Original: original, Written: written}
	_ = saveRecords(records)
	return true, h.ID + ": provider " + provider + " routed through Tokenfold"
}

func jsonProviderURL(file, provider string) (string, error) {
	raw, err := os.ReadFile(file)
	if err != nil {
		return "", err
	}
	var data struct {
		Providers map[string]struct {
			BaseURL string `json:"baseUrl"`
		} `json:"providers"`
	}
	if err := json.Unmarshal(raw, &data); err != nil {
		return "", err
	}
	entry, ok := data.Providers[provider]
	if !ok || entry.BaseURL == "" {
		return "", os.ErrNotExist
	}
	return entry.BaseURL, nil
}

func rewrite(file, host, provider, url string) error {
	if host == "omp" {
		return rewriteYAML(file, provider, url)
	}
	raw, err := os.ReadFile(file)
	if err != nil {
		return err
	}
	var data map[string]any
	if err := json.Unmarshal(raw, &data); err != nil {
		return err
	}
	providers, _ := data["providers"].(map[string]any)
	entry, _ := providers[provider].(map[string]any)
	if entry == nil {
		return os.ErrNotExist
	}
	entry["baseUrl"] = url
	body, _ := json.MarshalIndent(data, "", "  ")
	return os.WriteFile(file, append(body, '\n'), 0o644)
}

func yamlProviderURL(file, provider string) (string, error) {
	raw, err := os.ReadFile(file)
	if err != nil {
		return "", err
	}
	lines := strings.Split(string(raw), "\n")
	inProvider := false
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if strings.HasSuffix(trimmed, ":") && strings.HasPrefix(line, "  ") && !strings.HasPrefix(line, "   ") {
			inProvider = strings.TrimSuffix(trimmed, ":") == provider
			continue
		}
		if inProvider && strings.HasPrefix(trimmed, "baseUrl:") {
			return strings.TrimSpace(strings.TrimPrefix(trimmed, "baseUrl:")), nil
		}
	}
	return "", os.ErrNotExist
}

func rewriteYAML(file, provider, url string) error {
	raw, err := os.ReadFile(file)
	if err != nil {
		return err
	}
	lines := strings.Split(string(raw), "\n")
	inProvider := false
	changed := false
	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		if strings.HasSuffix(trimmed, ":") && strings.HasPrefix(line, "  ") && !strings.HasPrefix(line, "   ") {
			inProvider = strings.TrimSuffix(trimmed, ":") == provider
			continue
		}
		if inProvider && strings.HasPrefix(trimmed, "baseUrl:") {
			indent := line[:len(line)-len(strings.TrimLeft(line, " "))]
			lines[i] = indent + "baseUrl: " + url
			changed = true
			break
		}
	}
	if !changed {
		return os.ErrNotExist
	}
	return os.WriteFile(file, []byte(strings.Join(lines, "\n")), 0o644)
}

// Uninstall restores every routed provider and removes Tersio's Tokenfold bundles.
func Uninstall() (bool, error) {
	for id := range loadRecords() {
		if h, ok := hosts.Find(id); ok {
			_, _ = Route(h, false)
		}
	}
	dir := filepath.Join(config.Home(), "tokenfold")
	_, err := os.Stat(dir)
	existed := err == nil
	if err := os.RemoveAll(dir); err != nil {
		return false, err
	}
	return existed, nil
}

// Targets lists hosts with a measured route state.
func Targets() []map[string]any {
	out := []map[string]any{}
	for _, h := range hosts.All {
		if modelsFile(h) == "" {
			continue
		}
		out = append(out, map[string]any{
			"name": h.ID, "label": h.Label, "routed": Status(h),
			"durable": true, "agentInstalled": h.ExtensionsDir() != "" && !hasMissing(h),
			"agentPresent": h.Installed(),
		})
	}
	return out
}

func hasMissing(h hosts.Host) bool {
	dir := h.ExtensionsDir()
	if dir == "" {
		return false
	}
	_, err := os.Stat(filepath.Join(dir, "tokenfold"))
	return err != nil
}
