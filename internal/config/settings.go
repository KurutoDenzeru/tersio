// Package config reads and writes the shared Tersio settings store: flat defaults
// plus per-host overrides under hosts.<agent>.
package config

import (
	"encoding/json"
	"os"
	"path/filepath"
)

// Home is the Tersio data directory: $TERSIO_HOME, else ~/.tersio.
func Home() string {
	if dir := os.Getenv("TERSIO_HOME"); dir != "" {
		return dir
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ".tersio"
	}
	return filepath.Join(home, ".tersio")
}

// SettingsFile is the shared session-defaults file every host reads.
func SettingsFile() string { return filepath.Join(Home(), "settings.json") }

// Settings is the store: flat keys plus per-host sections under hosts.<agent>.
type Settings map[string]any

// Load reads the store. A missing or unreadable file is an empty store, never an error.
func Load() Settings {
	raw, err := os.ReadFile(SettingsFile())
	if err != nil {
		return Settings{}
	}
	out := Settings{}
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return Settings{}
	}
	return out
}

// Save writes the store atomically, keeping a .bak of the previous file.
func (s Settings) Save() error {
	dir := filepath.Dir(SettingsFile())
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	body, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	if previous, err := os.ReadFile(SettingsFile()); err == nil {
		_ = os.WriteFile(SettingsFile()+".bak", previous, 0o600)
	}
	tmp := SettingsFile() + ".tmp"
	if err := os.WriteFile(tmp, append(body, '\n'), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, SettingsFile())
}

// HostSection is the hosts.<agent> object, or nil when the host has no section.
func (s Settings) HostSection(host string) map[string]any {
	if host == "" {
		return nil
	}
	hosts, ok := s["hosts"].(map[string]any)
	if !ok {
		return nil
	}
	section, ok := hosts[host].(map[string]any)
	if !ok {
		return nil
	}
	return section
}

// Get returns one key, with the host override first and the shared value second.
func (s Settings) Get(key, host string) (any, bool) {
	if section := s.HostSection(host); section != nil {
		if value, ok := section[key]; ok {
			return value, true
		}
	}
	value, ok := s[key]
	return value, ok
}

// Set writes one key, into the host section when host is set and the flat store otherwise.
func (s Settings) Set(key string, value any, host string) {
	if host == "" {
		s[key] = value
		return
	}
	hosts, ok := s["hosts"].(map[string]any)
	if !ok {
		hosts = map[string]any{}
		s["hosts"] = hosts
	}
	section, ok := hosts[host].(map[string]any)
	if !ok {
		section = map[string]any{}
		hosts[host] = section
	}
	section[key] = value
}

// String returns a string value, or the fallback when the key is missing or not a string.
func (s Settings) String(key, host, fallback string) string {
	if value, ok := s.Get(key, host); ok {
		if text, ok := value.(string); ok && text != "" {
			return text
		}
	}
	return fallback
}

// Bool returns a boolean value, or the fallback when the key is missing or not a boolean.
func (s Settings) Bool(key, host string, fallback bool) bool {
	if value, ok := s.Get(key, host); ok {
		if flag, ok := value.(bool); ok {
			return flag
		}
	}
	return fallback
}

// ComboLevels are the preset names comboDefault accepts.
var ComboLevels = []string{"off", "lite", "balanced", "max"}

// CavemanModes are the mode names cavemanDefault accepts.
var CavemanModes = []string{"off", "lite", "full", "ultra", "megacave-lite", "megacave-full", "megacave-ultra"}

// PonytailModes are the mode names ponytailDefault accepts.
var PonytailModes = []string{"off", "lite", "full", "ultra"}

// TokenfoldModes are the mode names tokenfoldDefault accepts.
var TokenfoldModes = []string{"off", "on"}

// CodegraphSyncModes are the sync names codegraphSync accepts.
var CodegraphSyncModes = []string{"live", "5m", "15m", "1h", "manual"}

// Valid reports whether value is one of the accepted names.
func Valid(value string, valid []string) bool {
	for _, item := range valid {
		if item == value {
			return true
		}
	}
	return false
}
