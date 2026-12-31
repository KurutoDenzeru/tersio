// Package update checks the registry for a newer CLI release.
package update

import (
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
	"github.com/KurutoDenzeru/tersio/internal/tree"
	"github.com/KurutoDenzeru/tersio/internal/ui"
)

// URL is the registry feed; TERSIO_UPDATE_URL points it at a stub in tests.

// AssetName is the release binary name for this platform.
func AssetName() string {
	return "tersio-" + runtime.GOOS + "-" + runtime.GOARCH
}

// Apply downloads the newest release binary and replaces the running one.
func Apply() (string, error) {
	latest := Latest()
	if latest == "" {
		return "", fmt.Errorf("could not read the latest release")
	}
	url := "https://github.com/KurutoDenzeru/tersio/releases/latest/download/" + AssetName()
	client := &http.Client{Timeout: 120 * time.Second}
	response, err := client.Get(url)
	if err != nil {
		return "", err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return "", fmt.Errorf("no release binary at %s (%d)", url, response.StatusCode)
	}
	self, err := os.Executable()
	if err != nil {
		return "", err
	}
	tmp := self + ".new"
	file, err := os.Create(tmp)
	if err != nil {
		return "", err
	}
	if _, err := io.Copy(file, response.Body); err != nil {
		file.Close()
		return "", err
	}
	file.Close()
	if err := os.Chmod(tmp, 0o755); err != nil {
		return "", err
	}
	if err := os.Rename(tmp, self); err != nil {
		return "", err
	}
	activity.Record("update", "Updated Tersio CLI", latest, true)
	return latest, nil
}

// UpdatePonytail fetches the newest Ponytail skills and license from npm into ~/.tersio/ponytail.
func UpdatePonytail() (string, error) {
	client := &http.Client{Timeout: 60 * time.Second}
	response, err := client.Get("https://registry.npmjs.org/@dietrichgebert/ponytail/latest")
	if err != nil {
		return "", err
	}
	defer response.Body.Close()
	var meta struct {
		Version string `json:"version"`
		Dist    struct {
			Tarball string `json:"tarball"`
		} `json:"dist"`
	}
	if response.StatusCode != http.StatusOK || json.NewDecoder(response.Body).Decode(&meta) != nil || meta.Version == "" || meta.Dist.Tarball == "" {
		return "", fmt.Errorf("could not read the latest Ponytail release from npm")
	}
	archiveResponse, err := client.Get(meta.Dist.Tarball)
	if err != nil {
		return "", err
	}
	defer archiveResponse.Body.Close()
	if archiveResponse.StatusCode != http.StatusOK {
		return "", fmt.Errorf("ponytail download failed: %s", archiveResponse.Status)
	}
	stage, err := os.MkdirTemp("", "tersio-ponytail-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(stage)
	archive := filepath.Join(stage, "pkg.tgz")
	file, err := os.Create(archive)
	if err != nil {
		return "", err
	}
	if _, err := io.Copy(file, archiveResponse.Body); err != nil {
		file.Close()
		return "", err
	}
	file.Close()
	target := filepath.Join(config.Home(), "ponytail")
	if err := os.MkdirAll(target, 0o755); err != nil {
		return "", err
	}
	paths := []string{"package/LICENSE", "package/package.json"}
	for _, name := range []string{"ponytail", "ponytail-audit", "ponytail-debt", "ponytail-gain", "ponytail-help", "ponytail-review"} {
		paths = append(paths, "package/skills/"+name+"/SKILL.md")
	}
	args := append([]string{"-xzf", archive, "-C", target, "--strip-components=1"}, paths...)
	if err := exec.Command("tar", args...).Run(); err != nil {
		return "", err
	}
	activity.Record("update", "Updated Ponytail", meta.Version, true)
	return meta.Version, nil
}

// UpdateCaveman refreshes the bundled Caveman rule files in every installed host tree.
func UpdateCaveman() (string, error) {
	source, err := tree.SourceDir()
	if err != nil {
		return "", err
	}
	copied := 0
	for _, h := range hosts.InstalledHosts() {
		target := h.ExtensionsDir()
		if target == "" {
			continue
		}
		for _, rel := range tree.FilesFor(h.ID) {
			if !strings.HasPrefix(rel, "caveman/") {
				continue
			}
			raw, err := os.ReadFile(filepath.Join(source, "extensions", filepath.FromSlash(rel)))
			if err != nil {
				continue
			}
			dest := filepath.Join(target, filepath.FromSlash(rel))
			if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
				return "", err
			}
			if err := os.WriteFile(dest, raw, 0o644); err != nil {
				return "", err
			}
			copied++
		}
	}
	if copied == 0 {
		return "", fmt.Errorf("no installed host extension tree to refresh")
	}
	version := "5.1.0"
	if data, err := os.ReadFile(filepath.Join(config.Home(), "state.json")); err == nil {
		var state struct {
			CavemanUpstream struct {
				Tag string `json:"tag"`
			} `json:"cavemanUpstream"`
		}
		if json.Unmarshal(data, &state) == nil && strings.TrimSpace(state.CavemanUpstream.Tag) != "" {
			version = strings.TrimPrefix(strings.TrimSpace(state.CavemanUpstream.Tag), "v")
		}
	}
	activity.Record("update", "Updated Caveman rule", version, true)
	return version, nil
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

// FetchVersion reads one version field from a JSON feed, trimming a leading v.
func FetchVersion(url, field string) string {
	client := &http.Client{Timeout: 5 * time.Second}
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return ""
	}
	req.Header.Set("Accept", "application/json")
	if strings.HasPrefix(url, "https://api.github.com/") {
		token := os.Getenv("GITHUB_TOKEN")
		if token == "" {
			token = os.Getenv("GH_TOKEN")
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
	}
	response, err := client.Do(req)
	if err != nil {
		return ""
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return ""
	}
	var body map[string]json.RawMessage
	if json.NewDecoder(response.Body).Decode(&body) != nil {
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
