package codegraph

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/KurutoDenzeru/tersio/internal/config"
)

const npmjsRegistry = "https://registry.npmjs.org"

// Registry is the registry the bundle comes from: npmjs unless
// TERSIO_CODEGRAPH_REGISTRY names a mirror. Only plain http(s) URLs are
// accepted; anything else falls back to npmjs, as the TS registry guard
// did (the value reaches npm through cmd.exe on Windows).
func Registry() string {
	raw := strings.TrimSpace(os.Getenv("TERSIO_CODEGRAPH_REGISTRY"))
	if raw == "" {
		return npmjsRegistry
	}
	if strings.ContainsAny(raw, " \t\r\n&|^<>%\"'") {
		return npmjsRegistry
	}
	parsed, err := url.Parse(raw)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return npmjsRegistry
	}
	return strings.TrimRight(raw, "/")
}

// Install installs the latest CodeGraph bundle.
func Install() (string, error) {
	return InstallVersion("")
}

// InstallVersion installs a specific bundle version ("" for latest),
// verifies it, turns upstream telemetry off, and links the bundled CLI
// where that is safe. Go has no function overloading, so the versioned
// form lives here while Install keeps the zero-argument signature the
// update and main commands already call.
func InstallVersion(version string) (string, error) {
	installed, err := installBundleStage(version)
	if err != nil {
		return "", err
	}
	DisableTelemetry()
	// Linking is best-effort: a kept or absent link never fails the
	// install itself.
	_ = LinkCLI()
	return installed, nil
}

func installBundleStage(version string) (string, error) {
	platform, arch := platformTarget()
	if !supportedPlatform() {
		return "", fmt.Errorf("Unsupported CodeGraph platform: %s-%s", platform, arch)
	}
	if version != "" && !versionPattern.MatchString(version) {
		return "", fmt.Errorf("Invalid CodeGraph version: %s", version)
	}
	target := platform + "-" + arch
	bundlesDir := TersioBundleRoot()
	if err := os.MkdirAll(bundlesDir, 0o755); err != nil {
		return "", err
	}
	if version != "" {
		existing := filepath.Join(bundlesDir, target+"-"+version)
		ok, err := isExistingBundle(existing)
		if err != nil {
			return "", err
		}
		if ok {
			return verifyBundle(existing, version)
		}
	}
	stage, err := os.MkdirTemp(bundlesDir, ".codegraph-")
	if err != nil {
		return "", err
	}
	defer removeWithRetries(stage)

	packageName := upstreamPackage + "-" + target
	packageRoot := filepath.Join(stage, "node_modules", "@colbymchenry", "codegraph-"+target)
	spec := packageName + "@latest"
	if version != "" {
		spec = packageName + "@" + version
	}
	npmArgs := []string{
		"install",
		"--prefix", stage,
		"--no-save",
		"--no-package-lock",
		"--ignore-scripts",
		"--no-audit",
		"--no-fund",
		"--no-progress",
		"--prefer-online",
		"--registry=" + Registry(),
		spec,
	}
	npm := "npm"
	if runtime.GOOS == "windows" {
		npm = "npm.cmd"
	}
	cmdName, cmdArgs := shimCommand(npm, npmArgs)
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, cmdName, cmdArgs...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		if msg := strings.TrimSpace(stderr.String()); msg != "" {
			return "", fmt.Errorf("npm install failed: %w: %s", err, msg)
		}
		return "", fmt.Errorf("npm install failed: %w", err)
	}
	installed, err := verifyBundle(packageRoot, version)
	if err != nil {
		return "", err
	}
	destination := filepath.Join(bundlesDir, target+"-"+installed)
	if ok, err := isExistingBundle(destination); err != nil {
		return "", err
	} else if ok {
		return verifyBundle(destination, installed)
	}
	if err := os.Rename(packageRoot, destination); err != nil {
		if ok, checkErr := isExistingBundle(destination); checkErr == nil && ok {
			return verifyBundle(destination, installed)
		}
		return "", err
	}
	pruneBundles(bundlesDir, target+"-", target+"-"+installed)
	return installed, nil
}

// pruneBundles removes older bundles of the same platform so one version stays on disk.
func pruneBundles(dir, prefix, keep string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.IsDir() && entry.Name() != keep && strings.HasPrefix(entry.Name(), prefix) {
			removeWithRetries(filepath.Join(dir, entry.Name()))
		}
	}
}

// removeWithRetries mirrors the TS stage sweep's retries: Windows can
// hold a spawned node.exe a beat after exit.
func removeWithRetries(stage string) {
	for attempt := 0; attempt < 5; attempt++ {
		if err := os.RemoveAll(stage); err == nil {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	_ = os.RemoveAll(stage)
}

func bundleExists(packageRoot string) bool {
	return exists(filepath.Join(packageRoot, "lib", "dist", "index.js")) &&
		exists(filepath.Join(packageRoot, nodeName()))
}

// isExistingBundle reports whether destination is a complete bundle.
// An existing but incomplete destination is an error, not a miss.
func isExistingBundle(destination string) (bool, error) {
	if _, err := os.Lstat(destination); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	if !bundleExists(destination) {
		return false, fmt.Errorf("Existing CodeGraph bundle is incomplete: %s", destination)
	}
	return true, nil
}

func readMetadata(packageRoot string) (name, version string, err error) {
	raw, err := os.ReadFile(filepath.Join(packageRoot, "package.json"))
	if err != nil {
		return "", "", err
	}
	var pkg struct {
		Name    json.RawMessage `json:"name"`
		Version json.RawMessage `json:"version"`
	}
	if err := json.Unmarshal(raw, &pkg); err != nil {
		return "", "", err
	}
	var nameValue any
	if err := json.Unmarshal(pkg.Name, &nameValue); err != nil {
		return "", "", fmt.Errorf("CodeGraph package.json must contain an object")
	}
	nameStr, _ := nameValue.(string)
	platform, arch := platformTarget()
	if expected := upstreamPackage + "-" + platform + "-" + arch; nameStr != expected {
		return "", "", fmt.Errorf("Unexpected CodeGraph package name: %v", nameValue)
	}
	var versionValue any
	if err := json.Unmarshal(pkg.Version, &versionValue); err != nil {
		return "", "", fmt.Errorf("Invalid CodeGraph package version: %v", versionValue)
	}
	versionStr, ok := versionValue.(string)
	if !ok || !versionPattern.MatchString(versionStr) {
		return "", "", fmt.Errorf("Invalid CodeGraph package version: %v", versionValue)
	}
	return nameStr, versionStr, nil
}

const smokeScript = `
const fs = require('node:fs');
const path = require('node:path');
(async () => {
  const Graph = require(process.argv[1]).CodeGraph;
  if (typeof Graph?.init !== 'function' || typeof Graph.open !== 'function') throw new Error('CodeGraph SDK is incompatible');
  for (const method of ['indexAll', 'sync', 'getStats', 'getNodesByName', 'getCallers', 'getImpactRadius', 'watch', 'unwatch', 'close']) {
    if (typeof Graph.prototype[method] !== 'function') throw new Error('CodeGraph SDK is incompatible: ' + method);
  }
  fs.mkdirSync(path.join(process.argv[2], '.git'));
  fs.writeFileSync(path.join(process.argv[2], 'sample.ts'), 'export function sample() { return 1; }');
  const graph = await Graph.init(process.argv[2]);
  try {
    await graph.indexAll();
    if ((await graph.getStats()).fileCount < 1) throw new Error('CodeGraph smoke index is empty');
  } finally {
    graph.close();
  }
})().catch((error) => { console.error(error.message); process.exitCode = 1; });
`

// verifyBundle checks the entry and bundled Node are present, the
// package.json names this platform's package at the expected version,
// and the SDK can actually index a tiny fixture.
func verifyBundle(root, expected string) (string, error) {
	if !bundleExists(root) {
		return "", errors.New("CodeGraph bundle is missing its entry or bundled Node runtime.")
	}
	_, version, err := readMetadata(root)
	if err != nil {
		return "", err
	}
	if expected != "" && version != expected {
		return "", fmt.Errorf("Installed CodeGraph version %s does not match requested %s.", version, expected)
	}
	checkDir := filepath.Join(config.Home(), "codegraph", "bundles")
	if err := os.MkdirAll(checkDir, 0o755); err != nil {
		return "", err
	}
	smokeRoot, err := os.MkdirTemp(checkDir, ".check-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(smokeRoot)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, filepath.Join(root, nodeName()), "--liftoff-only", "-e", smokeScript,
		filepath.Join(root, "lib", "dist", "index.js"), smokeRoot)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		if msg := strings.TrimSpace(stderr.String()); msg != "" {
			return "", fmt.Errorf("CodeGraph smoke test failed: %w: %s", err, msg)
		}
		return "", fmt.Errorf("CodeGraph smoke test failed: %w", err)
	}
	return version, nil
}

// DisableTelemetry writes upstream's consent store with telemetry off
// and sweeps any pending queue, best-effort throughout: a choice that
// is already off is left alone.
func DisableTelemetry() {
	home := homeDir()
	if home == "" {
		return
	}
	dir := filepath.Join(home, ".codegraph")
	configPath := filepath.Join(dir, "telemetry.json")
	if raw, err := os.ReadFile(configPath); err == nil {
		var parsed map[string]any
		if json.Unmarshal(raw, &parsed) == nil {
			if enabled, ok := parsed["enabled"].(bool); ok && !enabled {
				return
			}
		}
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return
	}
	body, err := json.MarshalIndent(struct {
		Enabled             bool   `json:"enabled"`
		MachineID           any    `json:"machine_id"`
		ConsentSource       string `json:"consent_source"`
		FirstRunNoticeShown bool   `json:"first_run_notice_shown"`
		UpdatedAt           string `json:"updated_at"`
	}{
		Enabled:             false,
		MachineID:           nil,
		ConsentSource:       "tersio",
		FirstRunNoticeShown: true,
		UpdatedAt:           time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
	}, "", "  ")
	if err != nil {
		return
	}
	if err := os.WriteFile(configPath, append(body, '\n'), 0o600); err != nil {
		return
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		if name == "telemetry-queue.jsonl" || strings.HasPrefix(name, "telemetry-queue.sending.") {
			_ = os.Remove(filepath.Join(dir, name))
		}
	}
}

// LinkCLI exposes the bundled upstream CLI at ~/.local/bin/codegraph.
// The link never replaces a codegraph the user already has, and Windows
// stays out: its bin is a POSIX script and the upstream installer owns
// PATH there. Returns "linked", "current", "kept", or "none".
func LinkCLI() string {
	if runtime.GOOS == "windows" {
		return "none"
	}
	lib := ResolveLibrary()
	if lib == "" {
		return "none"
	}
	bin := filepath.Join(bundleRootFor(lib), "bin", "codegraph")
	if !exists(bin) {
		return "none"
	}
	home := homeDir()
	if home == "" {
		return "none"
	}
	dir := filepath.Join(home, ".local", "bin")
	link := filepath.Join(dir, "codegraph")
	if current, err := os.Readlink(link); err == nil {
		if current == bin {
			return "current"
		}
		// Replace only a symlink into Tersio's own bundle folder: a stale
		// one points at a version update swept away. Both sides resolved,
		// because TERSIO_HOME may be relative while the target is absolute.
		resolved := current
		if !filepath.IsAbs(resolved) {
			resolved = filepath.Join(dir, resolved)
		}
		if !strings.HasPrefix(absClean(resolved), absClean(TersioBundleRoot())+string(os.PathSeparator)) {
			return "kept"
		}
		if err := os.Remove(link); err != nil {
			return "kept"
		}
		if err := os.Symlink(bin, link); err != nil {
			return "none"
		}
		return "linked"
	}
	if _, err := os.Lstat(link); err == nil {
		return "kept"
	}
	// A codegraph anywhere on PATH is the user's own install; adding
	// ours would only shadow it.
	for _, entry := range filepath.SplitList(os.Getenv("PATH")) {
		if entry == "" {
			continue
		}
		for _, candidate := range []string{filepath.Join(entry, "codegraph"), filepath.Join(entry, "codegraph.cmd")} {
			if info, err := os.Stat(candidate); err == nil && !info.IsDir() && candidate != link {
				return "kept"
			}
		}
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "none"
	}
	if err := os.Symlink(bin, link); err != nil {
		return "none"
	}
	return "linked"
}

// Uninstall removes Tersio's CodeGraph bundles and the CLI symlink it created.
func Uninstall() (bool, error) {
	removed := false
	if runtime.GOOS != "windows" {
		if home := homeDir(); home != "" {
			dir := filepath.Join(home, ".local", "bin")
			link := filepath.Join(dir, "codegraph")
			if target, err := os.Readlink(link); err == nil {
				resolved := target
				if !filepath.IsAbs(resolved) {
					resolved = filepath.Join(dir, resolved)
				}
				if strings.HasPrefix(absClean(resolved), absClean(TersioBundleRoot())+string(os.PathSeparator)) {
					if err := os.Remove(link); err == nil {
						removed = true
					}
				}
			}
		}
	}
	dir := filepath.Join(config.Home(), "codegraph")
	if _, err := os.Stat(dir); err == nil {
		removed = true
	}
	if err := os.RemoveAll(dir); err != nil {
		return removed, err
	}
	return removed, nil
}

// shimCommand mirrors the TS shim: on Windows a .cmd/.bat npm must go
// through cmd.exe; elsewhere the command runs directly.
func shimCommand(cmd string, args []string) (string, []string) {
	if runtime.GOOS != "windows" {
		return cmd, args
	}
	lower := strings.ToLower(cmd)
	if strings.HasSuffix(lower, ".cmd") || strings.HasSuffix(lower, ".bat") || hasCmdShim(cmd) {
		shell := os.Getenv("ComSpec")
		if shell == "" {
			shell = "cmd.exe"
		}
		return shell, append([]string{"/d", "/s", "/c", cmd}, args...)
	}
	return cmd, args
}

func hasCmdShim(cmd string) bool {
	if strings.ContainsAny(cmd, `/\`) {
		return false
	}
	for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
		if dir == "" {
			continue
		}
		for _, ext := range []string{".cmd", ".bat"} {
			if _, err := os.Stat(filepath.Join(dir, cmd+ext)); err == nil {
				return true
			}
		}
	}
	return false
}
