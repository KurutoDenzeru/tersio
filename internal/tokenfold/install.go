// Package tokenfold installs the platform Tokenfold bundle into ~/.tersio/tokenfold/bundles.
package tokenfold

import (
	"crypto/sha256"
	"encoding/hex"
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

	"github.com/KurutoDenzeru/tersio/internal/config"
)

// Pin is the Tokenfold release this Tersio version ships.
const Pin = "0.7.0"

const repo = "snchimata/tokenfold"

// Overridable in tests so the download and checksum paths run against a local server.
var (
	githubAPIBase = "https://api.github.com"
	githubBase    = "https://github.com"
)

func assetName() (string, string) {
	targets := map[string]string{
		"darwin/arm64":  "tokenfold-aarch64-apple-darwin.tar.gz",
		"darwin/amd64":  "tokenfold-x86_64-apple-darwin.tar.gz",
		"linux/arm64":   "tokenfold-aarch64-unknown-linux-musl.tar.gz",
		"linux/amd64":   "tokenfold-x86_64-unknown-linux-musl.tar.gz",
		"windows/amd64": "tokenfold-x86_64-pc-windows-msvc.tar.gz",
	}
	key := runtime.GOOS + "/" + runtime.GOARCH
	return targets[key], runtime.GOOS + "-" + runtime.GOARCH
}

func download(client *http.Client, url, dest string) error {
	response, err := client.Get(url)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("tokenfold download failed: %s", response.Status)
	}
	file, err := os.Create(dest)
	if err != nil {
		return err
	}
	defer file.Close()
	_, err = io.Copy(file, response.Body)
	return err
}

func validVersion(value string) bool {
	parts := strings.Split(value, ".")
	if len(parts) != 3 {
		return false
	}
	for _, part := range parts {
		if part == "" {
			return false
		}
		for _, c := range part {
			if c < '0' || c > '9' {
				return false
			}
		}
	}
	return true
}

// ReleaseAPI is the GitHub latest-release endpoint for Tokenfold.
func ReleaseAPI() string {
	return githubAPIBase + "/repos/" + repo + "/releases/latest"
}

// LatestVersion reads the newest Tokenfold release tag, falling back to Pin.
func LatestVersion() string {
	client := &http.Client{Timeout: 5 * time.Second}
	req, err := http.NewRequest(http.MethodGet, ReleaseAPI(), nil)
	if err != nil {
		return Pin
	}
	req.Header.Set("Accept", "application/json")
	if token := os.Getenv("GITHUB_TOKEN"); token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	} else if token := os.Getenv("GH_TOKEN"); token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	response, err := client.Do(req)
	if err != nil {
		return Pin
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return Pin
	}
	var body struct {
		Tag string `json:"tag_name"`
	}
	if json.NewDecoder(response.Body).Decode(&body) != nil {
		return Pin
	}
	version := strings.TrimPrefix(strings.TrimSpace(body.Tag), "v")
	if !validVersion(version) {
		return Pin
	}
	return version
}

// InstallBundle downloads, checksum-verifies, and extracts the latest Tokenfold bundle.
func InstallBundle() (string, error) {
	asset, target := assetName()
	if asset == "" {
		return "", fmt.Errorf("unsupported tokenfold platform: %s/%s", runtime.GOOS, runtime.GOARCH)
	}
	version := LatestVersion()
	destination := filepath.Join(config.Home(), "tokenfold", "bundles", target+"-"+version)
	if _, err := os.Stat(filepath.Join(destination, "tokenfold")); err == nil {
		return version, nil
	}
	stage, err := os.MkdirTemp("", "tersio-tokenfold-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(stage)
	client := &http.Client{Timeout: 5 * time.Minute}
	base := githubBase + "/" + repo + "/releases/download/v" + version
	archive, sums := filepath.Join(stage, asset), filepath.Join(stage, "SHA256SUMS")
	if err := download(client, base+"/SHA256SUMS", sums); err != nil {
		return "", err
	}
	if err := download(client, base+"/"+asset, archive); err != nil {
		return "", err
	}
	rawSums, err := os.ReadFile(sums)
	if err != nil {
		return "", err
	}
	expected := ""
	for _, line := range strings.Split(string(rawSums), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 2 && strings.TrimPrefix(fields[1], "*") == asset {
			expected = strings.ToLower(fields[0])
		}
	}
	raw, err := os.ReadFile(archive)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(raw)
	if expected == "" || hex.EncodeToString(sum[:]) != expected {
		return "", fmt.Errorf("tokenfold checksum mismatch for %s", asset)
	}
	extract := filepath.Join(stage, "extract")
	if err := os.MkdirAll(extract, 0o755); err != nil {
		return "", err
	}
	if err := exec.Command("tar", "-xzf", archive, "-C", extract).Run(); err != nil {
		return "", err
	}
	binary := filepath.Join(extract, "tokenfold")
	if runtime.GOOS == "windows" {
		binary += ".exe"
	}
	out, err := exec.Command(binary, "--version").Output()
	if err != nil || !strings.Contains(string(out), version) {
		return "", fmt.Errorf("tokenfold smoke test failed")
	}
	if err := os.MkdirAll(filepath.Dir(destination), 0o755); err != nil {
		return "", err
	}
	if err := os.RemoveAll(destination); err != nil {
		return "", err
	}
	if err := os.Rename(extract, destination); err != nil {
		return "", err
	}
	pruneBundles(filepath.Dir(destination), target+"-", filepath.Base(destination))
	return version, nil
}

// pruneBundles removes older bundles of the same platform so one version stays on disk.
func pruneBundles(dir, prefix, keep string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.IsDir() && entry.Name() != keep && strings.HasPrefix(entry.Name(), prefix) {
			_ = os.RemoveAll(filepath.Join(dir, entry.Name()))
		}
	}
}
