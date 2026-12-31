package usage

import (
	"bufio"
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/KurutoDenzeru/tersio/internal/config"
	"github.com/KurutoDenzeru/tersio/internal/hosts"
)

// sessionRoots lists the agent session trees Tersio reads, with the host each one belongs to.
func sessionRoots() []struct{ host, dir string } {
	var out []struct{ host, dir string }
	for _, id := range []string{"pi", "pig", "omp"} {
		if h, ok := hosts.Find(id); ok {
			out = append(out, struct{ host, dir string }{id, filepath.Join(h.AgentDir(), "sessions")})
		}
	}
	return out
}

type sessionLine struct {
	Type    string `json:"type"`
	Message struct {
		Role      string `json:"role"`
		Model     string `json:"model"`
		Provider  string `json:"provider"`
		Stop      string `json:"stopReason"`
		Timestamp int64  `json:"timestamp"`
		ID        string `json:"id"`
		Usage     struct {
			Input      int64 `json:"input"`
			Output     int64 `json:"output"`
			CacheRead  int64 `json:"cacheRead"`
			CacheWrite int64 `json:"cacheWrite"`
			Cost       struct {
				Total float64 `json:"total"`
			} `json:"cost"`
		} `json:"usage"`
	} `json:"message"`
}

// Sync reads new or changed session files and stores their assistant messages in usage.db.
func Sync() int {
	db, err := sql.Open("sqlite", DBPath())
	if err != nil {
		return 0
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE IF NOT EXISTS files (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT UNIQUE NOT NULL, mtime REAL NOT NULL, size INTEGER NOT NULL);`); err != nil {
		return 0
	}
	if _, err := db.Exec(`CREATE TABLE IF NOT EXISTS messages (file_id INTEGER NOT NULL, t REAL, model TEXT NOT NULL, i INTEGER NOT NULL, o INTEGER NOT NULL, d REAL, tf REAL, cr INTEGER NOT NULL, cw INTEGER NOT NULL, usd REAL, usd_estimated INTEGER NOT NULL DEFAULT 0, st TEXT NOT NULL, code REAL, note TEXT, tools TEXT NOT NULL DEFAULT '[]', h TEXT, a TEXT, id TEXT, tc TEXT, p TEXT, cwd TEXT);`); err != nil {
		return 0
	}
	inserted := 0
	for _, root := range sessionRoots() {
		_ = filepath.Walk(root.dir, func(path string, info os.FileInfo, err error) error {
			if err != nil || info.IsDir() || !strings.HasSuffix(path, ".jsonl") {
				return nil
			}
			inserted += syncFile(db, path, info, root.host)
			return nil
		})
	}
	return inserted
}

func syncFile(db *sql.DB, path string, info os.FileInfo, host string) int {
	var fileID int64
	var mtime float64
	var size int64
	err := db.QueryRow("SELECT id, mtime, size FROM files WHERE path = ?", path).Scan(&fileID, &mtime, &size)
	if err == nil && int64(info.ModTime().Unix()) == int64(mtime) && info.Size() == size {
		return 0
	}
	if err != nil {
		result, insertErr := db.Exec("INSERT INTO files (path, mtime, size) VALUES (?, ?, ?)", path, float64(info.ModTime().Unix()), info.Size())
		if insertErr != nil {
			return 0
		}
		fileID, _ = result.LastInsertId()
	} else {
		_, _ = db.Exec("UPDATE files SET mtime = ?, size = ? WHERE id = ?", float64(info.ModTime().Unix()), info.Size(), fileID)
	}
	_, _ = db.Exec("DELETE FROM messages WHERE file_id = ?", fileID)

	file, err := os.Open(path)
	if err != nil {
		return 0
	}
	defer file.Close()
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 0, 64*1024), 8*1024*1024)
	count := 0
	index := 0
	for scanner.Scan() {
		index++
		var line sessionLine
		if json.Unmarshal(scanner.Bytes(), &line) != nil || line.Type != "message" {
			continue
		}
		m := line.Message
		if m.Role != "assistant" || m.Timestamp == 0 || m.Usage.Input+m.Usage.Output == 0 {
			continue
		}
		id := m.ID
		if id == "" {
			id = path + "#" + string(rune(index))
		}
		_, execErr := db.Exec(
			"INSERT OR IGNORE INTO messages (file_id, t, model, i, o, cr, cw, usd, st, h, p, id, tools) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]')",
			fileID, float64(m.Timestamp), m.Model, m.Usage.Input, m.Usage.Output,
			m.Usage.CacheRead, m.Usage.CacheWrite, m.Usage.Cost.Total, m.Stop, host, m.Provider, id,
		)
		if execErr == nil {
			count++
		}
	}
	return count
}

// ActivityPath is the shared activity log.
func ActivityPath() string { return filepath.Join(config.Home(), "activity.jsonl") }
