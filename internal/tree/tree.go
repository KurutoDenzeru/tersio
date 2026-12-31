// Package tree installs and checks the extension tree a host loads from its agent directory.
package tree

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/KurutoDenzeru/tersio/internal/hosts"
)

// Files is every extension file a host tree holds, relative to extensions/.
var Files = []string{
	"shared/host.ts",
	"shared/session-state.ts",
	"shared/status.ts",
	"shared/types.ts",
	"shared/plugin-settings.ts",
	"shared/usage-ledger.ts",
	"shared/state.ts",
	"shared/sqlite.ts",
	"shared/pricing.ts",
	"shared/carbon.ts",
	"shared/utils.ts",
	"shared/rtk-eligible.ts",
	"shared/rtk-rewrite.ts",
	"shared/updater.ts",
	"shared/tokenfold-proxy.ts",
	"shared/tokenfold-agent.ts",
	"shared/live-model.ts",
	"shared/tokenfold-routing.ts",
	"shared/tokenfold-routes.ts",
	"shared/tokenfold-runtime.ts",
	"shared/tokenfold-gain.ts",
	"shared/jsonc-edit.ts",
	"shared/host-caps.ts",
	"shared/mcp-config.ts",
	"shared/codex-state.ts",
	"shared/claude-state.ts",
	"shared/claude-plugin.ts",
	"shared/codex-transcript.ts",
	"shared/mode-notice.ts",
	"shared/cache-store.ts",
	"caveman/index.ts",
	"caveman/caveman.ts",
	"caveman/rule.md",
	"caveman/rule-lite.md",
	"caveman/rule-megacave-lite.md",
	"caveman/rule-megacave-ultra.md",
	"caveman/rule-ultra.md",
	"caveman/rule-megacave.md",
	"tokenfold/index.ts",
	"tokenfold/tokenfold.ts",
	"tokenfold/omp.ts",
	"tokenfold/install.ts",
	"rtk/session.ts",
	"rtk/filter.ts",
	"trim2/index.ts",
	"trim2/trim2.ts",
	"shared/trim2-sidecar.ts",
	"timing/index.ts",
	"timing/timing.ts",
	"combo/index.ts",
	"combo/combo.ts",
	"commands/index.ts",
	"commands/commands.ts",
	"codegraph/codegraph.ts",
	"codegraph/client.ts",
	"codegraph/install.ts",
	"codegraph/index.ts",
	"codegraph/hosts.ts",
	"codegraph/shared.ts",
	"codegraph/status-file.ts",
	"codegraph/types.ts",
	"codegraph/worker.ts",
	"server.ts",
}

// piRTKManifest registers Tersio's rtk hook with pi and PiG; no other host reads it that way.
const piRTKManifest = "rtk/package.json"

const piRTKManifestBody = "{\n  \"pi\": {\n    \"extensions\": [\n      \"./session.ts\",\n      \"./filter.ts\"\n    ]\n  }\n}\n"

// FilesFor is the file list one host tree holds: server.ts is OpenCode's entry only,
// and pi and PiG also carry the rtk manifest.
func FilesFor(host string) []string {
	files := make([]string, 0, len(Files)+1)
	for _, rel := range Files {
		if rel == "server.ts" && host != "opencode" {
			continue
		}
		files = append(files, rel)
	}
	if host == "pi" || host == "pig" {
		files = append(files, piRTKManifest)
	}
	return files
}

// SourceDir finds the checkout that holds extensions/: $TERSIO_SOURCE, else walking up from the cwd.
func SourceDir() (string, error) {
	if dir := os.Getenv("TERSIO_SOURCE"); dir != "" {
		return dir, nil
	}
	dir, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for {
		if info, err := os.Stat(filepath.Join(dir, "extensions")); err == nil && info.IsDir() {
			if _, err := os.Stat(filepath.Join(dir, "package.json")); err == nil {
				return dir, nil
			}
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", fmt.Errorf("no Tersio checkout found from here; set TERSIO_SOURCE")
		}
		dir = parent
	}
}

// Install copies the extension tree into the host's agent directory. It returns the files written.
func Install(host hosts.Host, source string, dryRun bool) ([]string, error) {
	target := host.ExtensionsDir()
	if target == "" {
		return nil, fmt.Errorf("%s keeps no extension tree; use its plugin or hook route", host.Label)
	}
	written := make([]string, 0, len(Files))
	for _, rel := range FilesFor(host.ID) {
		if rel == piRTKManifest {
			dest := filepath.Join(target, filepath.FromSlash(rel))
			if !dryRun {
				if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
					return written, err
				}
				if err := os.WriteFile(dest, []byte(piRTKManifestBody), 0o644); err != nil {
					return written, err
				}
			}
			written = append(written, rel)
			continue
		}
		from := filepath.Join(source, "extensions", filepath.FromSlash(rel))
		dest := filepath.Join(target, filepath.FromSlash(rel))
		if !dryRun {
			if err := copyFile(from, dest); err != nil {
				return written, err
			}
		}
		written = append(written, rel)
	}
	return written, nil
}

// Missing lists the tree files a host directory does not have yet.
func Missing(host hosts.Host) []string {
	target := host.ExtensionsDir()
	if target == "" {
		return nil
	}
	var missing []string
	for _, rel := range FilesFor(host.ID) {
		if _, err := os.Stat(filepath.Join(target, filepath.FromSlash(rel))); err != nil {
			missing = append(missing, rel)
		}
	}
	return missing
}

// Stale lists the tree files whose bytes differ from the checkout.
func Stale(host hosts.Host, source string) []string {
	target := host.ExtensionsDir()
	if target == "" {
		return nil
	}
	var stale []string
	for _, rel := range FilesFor(host.ID) {
		if rel == piRTKManifest {
			continue
		}
		from := filepath.Join(source, "extensions", filepath.FromSlash(rel))
		dest := filepath.Join(target, filepath.FromSlash(rel))
		want, err := os.ReadFile(from)
		if err != nil {
			continue
		}
		got, err := os.ReadFile(dest)
		if err != nil || string(got) != string(want) {
			stale = append(stale, rel)
		}
	}
	return stale
}

// Remove deletes the extension tree from a host agent directory.
func Remove(host hosts.Host, dryRun bool) ([]string, error) {
	target := host.ExtensionsDir()
	if target == "" {
		return nil, nil
	}
	removed := make([]string, 0, len(Files))
	dirs := map[string]bool{}
	for _, rel := range FilesFor(host.ID) {
		path := filepath.Join(target, filepath.FromSlash(rel))
		if _, err := os.Stat(path); err != nil {
			continue
		}
		if !dryRun {
			if err := os.Remove(path); err != nil {
				return removed, err
			}
		}
		removed = append(removed, rel)
		dirs[filepath.Dir(path)] = true
	}
	if !dryRun {
		for dir := range dirs {
			_ = os.Remove(dir)
		}
	}
	return removed, nil
}

func copyFile(from, to string) error {
	in, err := os.Open(from)
	if err != nil {
		return err
	}
	defer in.Close()
	if err := os.MkdirAll(filepath.Dir(to), 0o755); err != nil {
		return err
	}
	out, err := os.Create(to)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

// Summary is the human line for a set of paths, capped so a large tree stays readable.
func Summary(paths []string) string {
	if len(paths) <= 4 {
		return strings.Join(paths, ", ")
	}
	return fmt.Sprintf("%s and %d more", strings.Join(paths[:3], ", "), len(paths)-3)
}
