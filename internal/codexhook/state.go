package codexhook

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/KurutoDenzeru/tersio/internal/config"
)

// SessionFile is where per-session mode patches live: the Tersio home,
// exactly as the TS codexSessionFile() placed it.
func SessionFile() string {
	return filepath.Join(config.Home(), sessionModesFile)
}

// sessionKey sanitises a session_id the way the TS helper does: trim, map
// every character outside [a-zA-Z0-9._-] to '-', cap at 160, empty is no key.
func sessionKey(value any) (string, bool) {
	key := strings.TrimSpace(jsString(value))
	var b strings.Builder
	for _, r := range key {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '.' || r == '_' || r == '-' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	key = b.String()
	if len(key) > 160 {
		key = key[:160]
	}
	return key, key != ""
}

func updatedAtOf(entry map[string]any) int64 {
	switch v := entry["updatedAt"].(type) {
	case float64:
		return int64(v)
	case int64:
		return v
	case int:
		return int64(v)
	}
	return 0
}

// readCodexSessions parses the session map, keeping only the five mode keys
// (string or boolean values) and a numeric updatedAt. Anything unreadable
// or malformed reads as an empty map.
func readCodexSessions() map[string]map[string]any {
	out := map[string]map[string]any{}
	raw, err := os.ReadFile(SessionFile())
	if err != nil {
		return out
	}
	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil || parsed == nil {
		return out
	}
	for key, value := range parsed {
		row, ok := value.(map[string]any)
		if !ok {
			continue
		}
		entry := map[string]any{"updatedAt": float64(0)}
		if updated, isNumber := row["updatedAt"].(float64); isNumber {
			entry["updatedAt"] = updated
		}
		for _, mode := range sessionModeKeys {
			if stored, present := row[mode]; present {
				switch stored.(type) {
				case string, bool:
					entry[mode] = stored
				}
			}
		}
		out[key] = entry
	}
	return out
}

func readSessionMode(sessionID any, key string) (any, bool) {
	id, ok := sessionKey(sessionID)
	if !ok {
		return nil, false
	}
	entry, ok := readCodexSessions()[id]
	if !ok {
		return nil, false
	}
	value, ok := entry[key]
	return value, ok
}

// pruneCodexSessions drops sessions older than the TTL, then keeps the 100
// most recently updated. Ties break by key so pruning is deterministic.
func pruneCodexSessions(sessions map[string]map[string]any, now int64) {
	for key, entry := range sessions {
		if now-updatedAtOf(entry) > sessionTTL {
			delete(sessions, key)
		}
	}
	if len(sessions) <= sessionLimit {
		return
	}
	keys := make([]string, 0, len(sessions))
	for key := range sessions {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	sort.SliceStable(keys, func(i, j int) bool {
		return updatedAtOf(sessions[keys[i]]) > updatedAtOf(sessions[keys[j]])
	})
	keep := make(map[string]bool, sessionLimit)
	for _, key := range keys[:sessionLimit] {
		keep[key] = true
	}
	for key := range sessions {
		if !keep[key] {
			delete(sessions, key)
		}
	}
}

// ApplyCodexModePatch persists a mode change for one Codex session, leaving
// the host and shared defaults untouched. It reports whether the write
// landed; a bad session id or a failed write returns false.
func ApplyCodexModePatch(sessionID any, patch map[string]any) bool {
	id, ok := sessionKey(sessionID)
	if !ok {
		return false
	}
	now := time.Now().UnixMilli()
	sessions := readCodexSessions()
	merged := make(map[string]any, len(patch)+1)
	for key, value := range sessions[id] {
		merged[key] = value
	}
	for key, value := range patch {
		switch value.(type) {
		case string, bool:
			merged[key] = value
		}
	}
	merged["updatedAt"] = now
	sessions[id] = merged
	pruneCodexSessions(sessions, now)
	body, err := json.MarshalIndent(sessions, "", "  ")
	if err != nil {
		return false
	}
	return writeTextAtomic(SessionFile(), string(body)+"\n") == nil
}

// writeTextAtomic replaces a file through a unique sibling, creating parent
// directories and preserving an existing file's mode, as the TS
// writeTextAtomic does.
func writeTextAtomic(file, text string) error {
	dir := filepath.Dir(file)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	var mode os.FileMode = 0o600
	if previous, err := os.Stat(file); err == nil {
		mode = previous.Mode().Perm()
	}
	var suffix [4]byte
	if _, err := rand.Read(suffix[:]); err != nil {
		return err
	}
	tmp := filepath.Join(dir, "."+filepath.Base(file)+"."+hex.EncodeToString(suffix[:])+".tmp")
	if err := os.WriteFile(tmp, []byte(text), mode); err != nil {
		return err
	}
	if err := os.Rename(tmp, file); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}
