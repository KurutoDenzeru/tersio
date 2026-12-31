// Package activity appends the JSONL log of changes the CLI, TUI, and dashboard make.
package activity

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/KurutoDenzeru/tersio/internal/config"
)

const maxLines = 4000

type entry struct {
	At     int64  `json:"at"`
	Kind   string `json:"kind"`
	Title  string `json:"title"`
	Detail string `json:"detail,omitempty"`
	OK     *bool  `json:"ok,omitempty"`
}

// Path is ~/.tersio/activity.jsonl.
func Path() string { return filepath.Join(config.Home(), "activity.jsonl") }

// Record appends one entry; a log failure never fails the command that produced it.
func Record(kind, title, detail string, ok bool) {
	e := entry{At: time.Now().UnixMilli(), Kind: kind, Title: title, Detail: detail, OK: &ok}
	body, err := json.Marshal(e)
	if err != nil {
		return
	}
	file := Path()
	if os.MkdirAll(filepath.Dir(file), 0o755) != nil {
		return
	}
	f, err := os.OpenFile(file, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return
	}
	_, _ = f.Write(append(body, '\n'))
	_ = f.Close()
	trim(file)
}

func trim(file string) {
	raw, err := os.ReadFile(file)
	if err != nil {
		return
	}
	lines := strings.Split(strings.TrimRight(string(raw), "\n"), "\n")
	if len(lines) <= maxLines {
		return
	}
	_ = os.WriteFile(file, []byte(strings.Join(lines[len(lines)-maxLines:], "\n")+"\n"), 0o644)
}
