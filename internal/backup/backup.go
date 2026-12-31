// Package backup snapshots the shared usage database.
package backup

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/KurutoDenzeru/tersio/internal/config"
	"github.com/KurutoDenzeru/tersio/internal/usage"
)

// Dir is the snapshot directory.
func Dir() string { return filepath.Join(config.Home(), "backups") }

// List returns the snapshot file names, newest first.
func List() []string {
	entries, err := os.ReadDir(Dir())
	if err != nil {
		return []string{}
	}
	var names []string
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".snap") {
			names = append(names, entry.Name())
		}
	}
	sort.Sort(sort.Reverse(sort.StringSlice(names)))
	return names
}

// Create copies the usage database into a new snapshot and returns its name.
func Create() (string, error) {
	if err := os.MkdirAll(Dir(), 0o755); err != nil {
		return "", err
	}
	source, err := os.Open(usage.DBPath())
	if err != nil {
		return "", err
	}
	defer source.Close()
	name := "data-" + time.Now().Format("20060102150405") + ".snap"
	target, err := os.Create(filepath.Join(Dir(), name))
	if err != nil {
		return "", err
	}
	defer target.Close()
	if _, err := target.ReadFrom(source); err != nil {
		return "", err
	}
	return name, nil
}

// Restore copies a snapshot over the live database.
func Restore(name string) bool {
	if strings.Contains(name, "/") || strings.Contains(name, "..") {
		return false
	}
	source, err := os.Open(filepath.Join(Dir(), name))
	if err != nil {
		return false
	}
	defer source.Close()
	target, err := os.Create(usage.DBPath())
	if err != nil {
		return false
	}
	defer target.Close()
	_, err = target.ReadFrom(source)
	return err == nil
}

// Delete removes one snapshot.
func Delete(name string) bool {
	if strings.Contains(name, "/") || strings.Contains(name, "..") {
		return false
	}
	return os.Remove(filepath.Join(Dir(), name)) == nil
}
