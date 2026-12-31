// Package update checks the registry for a newer CLI release.
package update

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/KurutoDenzeru/tersio/internal/activity"
	"github.com/KurutoDenzeru/tersio/internal/codegraph"
	"github.com/KurutoDenzeru/tersio/internal/config"
	"github.com/KurutoDenzeru/tersio/internal/hosts"
	"github.com/KurutoDenzeru/tersio/internal/tokenfold"
	"github.com/KurutoDenzeru/tersio/internal/ui"
)

// Overridable in tests so every download path runs against a local server.
var (
	releaseDownloadBase = "https://github.com/KurutoDenzeru/tersio/releases/latest/download/"
	executablePath      = os.Executable
	ponytailLatestURL   = "https://registry.npmjs.org/@dietrichgebert/ponytail/latest"
	cavemanReleaseURL   = "https://api.github.com/repos/JuliusBrussee/caveman/releases/latest"
	cavemanRawBase      = "https://raw.githubusercontent.com/JuliusBrussee/caveman"
)

// URL is the registry feed; TERSIO_UPDATE_URL points it at a stub in tests.

// AssetName is the release binary name for this platform.
func AssetName() string {
	return "tersio-" + runtime.GOOS + "-" + runtime.GOARCH
}

func downloadFile(url, dest string) error {
	client := &http.Client{Timeout: 5 * time.Minute}
	response, err := client.Get(url)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("download %s failed: %s", url, response.Status)
	}
	file, err := os.Create(dest)
	if err != nil {
		return err
	}
	defer file.Close()
	_, err = io.Copy(file, response.Body)
	return err
}

// Apply downloads the newest release binary, smoke-checks it, and replaces the running one.
func Apply() (string, error) {
	latest := Latest()
	if latest == "" {
		return "", fmt.Errorf("could not read the latest release")
	}
	self, err := executablePath()
	if err != nil {
		return "", err
	}
	if err := installReleaseBinary(self, latest); err != nil {
		return "", err
	}
	activity.Record("update", "Updated Tersio CLI", latest, true)
	return latest, nil
}

func installReleaseBinary(self, latest string) error {
	url := releaseDownloadBase + AssetName()
	tmp := self + ".new"
	keepTmp := false
	defer func() {
		if !keepTmp {
			_ = os.Remove(tmp)
		}
	}()
	if err := downloadFile(url, tmp); err != nil {
		return err
	}
	info, err := os.Stat(tmp)
	if err != nil {
		return err
	}
	if info.Size() == 0 {
		return fmt.Errorf("downloaded release binary is empty")
	}
	if err := os.Chmod(tmp, 0o755); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, tmp, "--version").Output()
	if err != nil {
		return fmt.Errorf("downloaded release failed its smoke check: %w", err)
	}
	want := strings.TrimPrefix(latest, "v")
	matched := false
	for _, field := range strings.Fields(string(out)) {
		if strings.TrimPrefix(field, "v") == want {
			matched = true
			break
		}
	}
	if !matched {
		return fmt.Errorf("downloaded release reported %q, want %s", strings.TrimSpace(string(out)), latest)
	}
	if err := os.Rename(tmp, self); err != nil {
		return err
	}
	keepTmp = true
	return nil
}

// UpdatePonytail fetches the newest Ponytail skills and license from npm, validates
// them in a staging folder, then swaps them into ~/.tersio/ponytail.
func UpdatePonytail() (string, error) {
	var meta struct {
		Version string `json:"version"`
		Dist    struct {
			Tarball string `json:"tarball"`
		} `json:"dist"`
	}
	if fetchJSON(ponytailLatestURL, &meta) != nil || meta.Version == "" || meta.Dist.Tarball == "" {
		return "", fmt.Errorf("could not read the latest Ponytail release from npm")
	}
	if err := os.MkdirAll(config.Home(), 0o755); err != nil {
		return "", err
	}
	stage, err := os.MkdirTemp(config.Home(), ".ponytail-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(stage)
	archive := filepath.Join(stage, "pkg.tgz")
	if err := downloadFile(meta.Dist.Tarball, archive); err != nil {
		return "", err
	}
	extract := filepath.Join(stage, "extract")
	if err := os.MkdirAll(extract, 0o755); err != nil {
		return "", err
	}
	files := []string{"LICENSE", "package.json"}
	for _, name := range []string{"ponytail", "ponytail-audit", "ponytail-debt", "ponytail-gain", "ponytail-help", "ponytail-review"} {
		files = append(files, "skills/"+name+"/SKILL.md")
	}
	args := []string{"-xzf", archive, "-C", extract, "--strip-components=1"}
	for _, file := range files {
		args = append(args, "package/"+file)
	}
	if err := exec.Command("tar", args...).Run(); err != nil {
		return "", fmt.Errorf("ponytail extract failed: %w", err)
	}
	for _, file := range files {
		if _, err := os.Stat(filepath.Join(extract, filepath.FromSlash(file))); err != nil {
			return "", fmt.Errorf("ponytail archive missing %s", file)
		}
	}
	if err := verifyPonytailVersion(extract, meta.Version); err != nil {
		return "", err
	}
	if err := swapDir(extract, filepath.Join(config.Home(), "ponytail")); err != nil {
		return "", err
	}
	activity.Record("update", "Updated Ponytail", meta.Version, true)
	return meta.Version, nil
}

func verifyPonytailVersion(dir, want string) error {
	raw, err := os.ReadFile(filepath.Join(dir, "package.json"))
	if err != nil {
		return err
	}
	var pkg struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(raw, &pkg); err != nil || pkg.Version != want {
		return fmt.Errorf("ponytail archive version %q does not match %q", pkg.Version, want)
	}
	return nil
}

// swapDir replaces target with stage, restoring the old folder if the swap fails.
func swapDir(stage, target string) error {
	backup := target + ".bak"
	_ = os.RemoveAll(backup)
	hadTarget := false
	if _, err := os.Stat(target); err == nil {
		if err := os.Rename(target, backup); err != nil {
			return err
		}
		hadTarget = true
	}
	if err := os.Rename(stage, target); err != nil {
		if hadTarget {
			_ = os.Rename(backup, target)
		}
		return err
	}
	if hadTarget {
		_ = os.RemoveAll(backup)
	}
	return nil
}

var cavemanRules = []struct {
	name  string
	body  string
	adapt bool
}{
	{"rule.md", "skills/caveman/SKILL.md", true},
	{"rule-ultra.md", "skills/ultracave/SKILL.md", false},
	{"rule-megacave.md", "skills/megacave/SKILL.md", false},
}

func adaptCavemanFull(text string) string {
	return strings.ReplaceAll(text, "`/caveman-compress` exempt.", "`/caveman-compress`, where the host offers it, is exempt.")
}

// UninstallPonytail removes the npm-installed Ponytail skills directory.
func UninstallPonytail() (bool, error) {
	dir := filepath.Join(config.Home(), "ponytail")
	_, err := os.Stat(dir)
	existed := err == nil
	if err := os.RemoveAll(dir); err != nil {
		return false, err
	}
	_ = os.RemoveAll(dir + ".bak")
	return existed, nil
}

// UninstallCaveman removes the Caveman rule files from every installed host
// extension tree and OMP plugin copy. It returns true if any files were removed.
func UninstallCaveman() (bool, error) {
	removed := false
	dirs := map[string]bool{}
	for _, h := range hosts.InstalledHosts() {
		if dir := h.ExtensionsDir(); dir != "" {
			dirs[dir] = true
		}
	}
	for _, dir := range ompPluginTreeDirs() {
		dirs[dir] = true
	}
	for dir := range dirs {
		cavemanDir := filepath.Join(dir, "caveman")
		for _, name := range []string{"rule.md", "rule-ultra.md", "rule-megacave.md"} {
			if _, err := os.Stat(filepath.Join(cavemanDir, name)); err == nil {
				removed = true
			}
		}
		if err := os.RemoveAll(cavemanDir); err != nil {
			return removed, err
		}
	}
	return removed, nil
}

// UpdateCaveman fetches the latest Caveman release bodies and refreshes the rule
// files in every installed host extension tree, rolling back on any write error.
func UpdateCaveman() (string, error) {
	var release struct {
		TagName string `json:"tag_name"`
	}
	if err := fetchJSON(cavemanReleaseURL, &release); err != nil || strings.TrimSpace(release.TagName) == "" {
		return "", fmt.Errorf("could not read the latest Caveman release")
	}
	tag := strings.TrimSpace(release.TagName)
	seen := map[string]bool{}
	var targets []string
	add := func(dir string) {
		if dir == "" || seen[dir] {
			return
		}
		if info, err := os.Stat(filepath.Join(dir, "caveman")); err == nil && info.IsDir() {
			seen[dir] = true
			targets = append(targets, dir)
		}
	}
	for _, h := range hosts.InstalledHosts() {
		add(h.ExtensionsDir())
	}
	for _, dir := range ompPluginTreeDirs() {
		add(dir)
	}
	if len(targets) == 0 {
		return "", fmt.Errorf("no installed host extension tree to refresh")
	}
	bodies := make([]string, len(cavemanRules))
	for i, rule := range cavemanRules {
		text, err := fetchText(cavemanRawBase + "/" + tag + "/" + rule.body)
		if err != nil {
			return "", fmt.Errorf("caveman %s: %w", rule.name, err)
		}
		if strings.TrimSpace(text) == "" {
			return "", fmt.Errorf("caveman %s is empty at %s", rule.name, tag)
		}
		if rule.adapt {
			text = adaptCavemanFull(text)
		}
		bodies[i] = text
	}
	for _, dir := range targets {
		if err := applyCaveman(dir, bodies); err != nil {
			return "", err
		}
	}
	if err := saveCavemanTag(tag); err != nil {
		return "", err
	}
	version := strings.TrimPrefix(tag, "v")
	activity.Record("update", "Updated Caveman rule", version, true)
	return version, nil
}

// OMPPluginDirs lists the OMP plugin roots for the given profile environment.
func OMPPluginDirs(home, configHome, piConfigDir, profile string) []string {
	root := piConfigDir
	if root == "" {
		root = ".omp"
	}
	if !filepath.IsAbs(root) {
		root = filepath.Join(home, root)
	}
	if configHome == "" {
		configHome = filepath.Join(home, ".config")
	}
	var out []string
	for _, base := range []string{root, filepath.Join(configHome, "omp")} {
		out = append(out, filepath.Join(base, "plugins"))
		if profile != "" && profile != "default" {
			out = append(out, filepath.Join(base, "profiles", profile, "plugins"))
		}
	}
	return out
}

// ompPluginTreeDirs lists the extension folders of OMP's plugin package copies.
func ompPluginTreeDirs() []string {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil
	}
	profile := strings.TrimSpace(os.Getenv("OMP_PROFILE"))
	if profile == "" {
		profile = strings.TrimSpace(os.Getenv("PI_PROFILE"))
	}
	var out []string
	for _, root := range OMPPluginDirs(home, os.Getenv("XDG_CONFIG_HOME"), os.Getenv("PI_CONFIG_DIR"), profile) {
		out = append(out, filepath.Join(root, "node_modules", "@krtclcdy", "tersio", "extensions"))
	}
	return out
}

func applyCaveman(extDir string, bodies []string) error {
	type saved struct {
		path string
		old  []byte
		had  bool
	}
	var done []saved
	rollback := func() {
		for i := len(done) - 1; i >= 0; i-- {
			item := done[i]
			if item.had {
				_ = os.WriteFile(item.path, item.old, 0o644)
			} else {
				_ = os.Remove(item.path)
			}
		}
	}
	for i, rule := range cavemanRules {
		dest := filepath.Join(extDir, "caveman", rule.name)
		old, err := os.ReadFile(dest)
		had := err == nil
		if had {
			_ = os.WriteFile(dest+".bak", old, 0o644)
		}
		done = append(done, saved{dest, old, had})
		if err := writeFileAtomic(dest, []byte(bodies[i]), 0o644); err != nil {
			rollback()
			return fmt.Errorf("caveman %s: %w", rule.name, err)
		}
		written, err := os.ReadFile(dest)
		if err != nil || string(written) != bodies[i] {
			rollback()
			return fmt.Errorf("caveman %s did not match the fetched body", rule.name)
		}
	}
	return nil
}

func saveCavemanTag(tag string) error {
	path := filepath.Join(config.Home(), "state.json")
	state := map[string]any{}
	if raw, err := os.ReadFile(path); err == nil {
		if err := json.Unmarshal(raw, &state); err != nil {
			return fmt.Errorf("state.json is not valid JSON: %w", err)
		}
		if state == nil {
			state = map[string]any{}
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	state["cavemanUpstream"] = map[string]any{"tag": tag, "at": time.Now().UnixMilli()}
	raw, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(path, append(raw, '\n'), 0o600)
}

func writeFileAtomic(dest string, data []byte, mode os.FileMode) error {
	dir := filepath.Dir(dest)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".tersio-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(name, mode); err != nil {
		return err
	}
	return os.Rename(name, dest)
}

// Addons updates the add-ons Tersio owns: Tokenfold, CodeGraph, and Ponytail.
func Addons() string {
	out := ""
	if version, err := tokenfold.InstallBundle(); err != nil {
		out += fmt.Sprintf("  [warn] tokenfold install failed: %v\n", err)
	} else {
		out += fmt.Sprintf("  [ok] tokenfold %s installed\n", version)
	}
	if version, err := codegraph.Install(); err != nil {
		out += fmt.Sprintf("  [warn] codegraph install failed: %v\n", err)
	} else {
		out += fmt.Sprintf("  [ok] codegraph %s installed\n", version)
	}
	if version, err := UpdatePonytail(); err != nil {
		out += fmt.Sprintf("  [warn] ponytail update failed: %v\n", err)
	} else {
		out += fmt.Sprintf("  [ok] ponytail %s installed\n", version)
	}
	return out
}

func URL() string {
	if value := os.Getenv("TERSIO_UPDATE_URL"); value != "" {
		return value
	}
	return "https://registry.npmjs.org/@krtclcdy/tersio/latest"
}

// ReleasesURL is the GitHub release feed; TERSIO_RELEASES_URL points it at a stub.
func ReleasesURL() string {
	if value := os.Getenv("TERSIO_RELEASES_URL"); value != "" {
		return value
	}
	return "https://api.github.com/repos/KurutoDenzeru/tersio/releases/latest"
}

func githubToken() string {
	if token := os.Getenv("GITHUB_TOKEN"); token != "" {
		return token
	}
	return os.Getenv("GH_TOKEN")
}

func fetchJSON(url string, out any) error {
	client := &http.Client{Timeout: 5 * time.Second}
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	if strings.HasPrefix(url, "https://api.github.com/") {
		if token := githubToken(); token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
	}
	response, err := client.Do(req)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("%s answered %s", url, response.Status)
	}
	return json.NewDecoder(response.Body).Decode(out)
}

func fetchText(url string) (string, error) {
	client := &http.Client{Timeout: 30 * time.Second}
	response, err := client.Get(url)
	if err != nil {
		return "", err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return "", fmt.Errorf("%s answered %s", url, response.Status)
	}
	raw, err := io.ReadAll(response.Body)
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

// FetchVersion reads one version field from a JSON feed, trimming a leading v.
func FetchVersion(url, field string) string {
	var body map[string]json.RawMessage
	if fetchJSON(url, &body) != nil {
		return ""
	}
	var value string
	if json.Unmarshal(body[field], &value) != nil {
		return ""
	}
	return strings.TrimPrefix(strings.TrimSpace(value), "v")
}

// PromptIfNewer checks npm and GitHub and asks to update when a newer release exists.
func PromptIfNewer(version string) {
	if !ui.TTY() {
		return
	}
	latest := Latest()
	if latest == "" || !Newer(latest, version) {
		return
	}
	res := ui.Confirm(fmt.Sprintf("tersio %s is available (installed %s). Update the Tersio CLI now?", latest, version), true)
	if res.Status != "confirmed" || !res.Value {
		return
	}
	installed, err := Apply()
	if err != nil {
		fmt.Println("  [fail] " + err.Error())
		return
	}
	fmt.Printf("  [ok] tersio %s installed\n", installed)
}

// Newer reports whether a is a higher version than b.
func Newer(a, b string) bool {
	parse := func(v string) [3]int {
		var out [3]int
		for i, part := range strings.Split(strings.TrimPrefix(v, "v"), ".") {
			if i > 2 {
				break
			}
			value := 0
			fmt.Sscanf(part, "%d", &value)
			out[i] = value
		}
		return out
	}
	left, right := parse(a), parse(b)
	for i := 0; i < 3; i++ {
		if left[i] != right[i] {
			return left[i] > right[i]
		}
	}
	return false
}

// Latest reads the newest published version from npm and GitHub, or "" when neither answers.
func Latest() string {
	type result struct {
		source  string
		version string
	}
	results := make(chan result, 2)
	go func() { results <- result{"npm", FetchVersion(URL(), "version")} }()
	go func() { results <- result{"github", FetchVersion(ReleasesURL(), "tag_name")} }()
	npm, github := "", ""
	for i := 0; i < 2; i++ {
		item := <-results
		if item.source == "npm" {
			npm = item.version
		} else {
			github = item.version
		}
	}
	if npm == "" {
		return github
	}
	if github != "" && Newer(github, npm) {
		return github
	}
	return npm
}

// Run is the tersio update command. Bare update only reports; --apply (or the
// --apply-update alias the TS delegation used) downloads the newest release
// binary; --addons refreshes Tokenfold and CodeGraph; --host <agent> refreshes
// the add-ons for that agent. --dry-run prints the plan without writing.
func Run(args []string, version string) int {
	apply, addons, dryRun := false, false, false
	host := ""
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--apply", "--apply-update":
			apply = true
		case "--addons":
			addons = true
		case "--dry-run":
			dryRun = true
		case "--host":
			if i+1 < len(args) {
				host = args[i+1]
				i++
			}
		}
	}
	if host != "" {
		if _, ok := hosts.Find(host); !ok {
			fmt.Printf("[fail] unknown host: %s\n", host)
			return 1
		}
	}
	if dryRun {
		latest := Latest()
		if latest == "" {
			fmt.Println("  [dry-run] could not read the latest release")
			return 0
		}
		if Newer(latest, version) {
			fmt.Printf("  [dry-run] would install tersio %s (installed %s)\n", latest, version)
		} else {
			fmt.Printf("  [dry-run] tersio %s is up to date\n", version)
		}
		if addons || host != "" {
			fmt.Println("  [dry-run] would refresh the Tokenfold and CodeGraph add-ons")
		}
		return 0
	}
	if addons || host != "" {
		fmt.Print(Addons())
		if host != "" {
			fmt.Printf("  [ok] add-ons refreshed for %s\n", host)
		}
		return 0
	}
	latest := Latest()
	if latest == "" {
		fmt.Println("  —  could not read the latest release")
		return 0
	}
	if !Newer(latest, version) {
		fmt.Printf("  ✅ tersio %s is up to date\n", version)
		return 0
	}
	fmt.Printf("  ↑  tersio %s is available (installed %s)\n", latest, version)
	if !apply {
		fmt.Println("  Run: tersio update --apply")
		return 0
	}
	installed, err := Apply()
	if err != nil {
		fmt.Println("  [fail] " + err.Error())
		return 1
	}
	fmt.Printf("  [ok] tersio %s installed\n", installed)
	return 0
}
