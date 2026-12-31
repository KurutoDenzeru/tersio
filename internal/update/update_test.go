package update

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func skipWindows(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("shell scripts are not used on Windows")
	}
}

func writeScript(t *testing.T, dir, name, body string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestApplyDownloadsSmokeChecksAndReplacesBinary(t *testing.T) {
	skipWindows(t)
	dir := t.TempDir()
	t.Setenv("TERSIO_HOME", t.TempDir())
	self := writeScript(t, dir, "tersio", "#!/bin/sh\necho \"tersio 1.0.0\"\n")
	script := "#!/bin/sh\necho \"tersio 9.9.9\"\n"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases":
			_, _ = w.Write([]byte(`{"tag_name":"v9.9.9"}`))
		case "/npm":
			_, _ = w.Write([]byte(`{"version":"9.9.9"}`))
		case "/" + AssetName():
			_, _ = w.Write([]byte(script))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	t.Setenv("TERSIO_UPDATE_URL", server.URL+"/npm")
	t.Setenv("TERSIO_RELEASES_URL", server.URL+"/releases")
	previousBase, previousExe := releaseDownloadBase, executablePath
	releaseDownloadBase = server.URL + "/"
	executablePath = func() (string, error) { return self, nil }
	t.Cleanup(func() { releaseDownloadBase, executablePath = previousBase, previousExe })

	got, err := Apply()
	if err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if got != "9.9.9" {
		t.Fatalf("Apply version = %q, want 9.9.9", got)
	}
	raw, err := os.ReadFile(self)
	if err != nil || string(raw) != script {
		t.Fatalf("binary was not replaced: %v %q", err, raw)
	}
	if _, err := os.Stat(self + ".new"); !os.IsNotExist(err) {
		t.Fatalf("temporary download left behind: %v", err)
	}
}

func TestInstallReleaseBinaryRejectsBadDownloads(t *testing.T) {
	skipWindows(t)
	cases := []struct {
		name   string
		status int
		body   string
		want   string
	}{
		{"missing", http.StatusNotFound, "", "failed"},
		{"empty", http.StatusOK, "", "empty"},
		{"wrong version", http.StatusOK, "#!/bin/sh\necho \"tersio 1.0.0\"\n", "want 9.9.9"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			self := writeScript(t, dir, "tersio", "#!/bin/sh\necho \"tersio 1.0.0\"\n")
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer server.Close()
			previousBase := releaseDownloadBase
			releaseDownloadBase = server.URL + "/"
			t.Cleanup(func() { releaseDownloadBase = previousBase })
			err := installReleaseBinary(self, "9.9.9")
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("error = %v, want substring %q", err, tc.want)
			}
			raw, readErr := os.ReadFile(self)
			if readErr != nil || string(raw) != "#!/bin/sh\necho \"tersio 1.0.0\"\n" {
				t.Fatalf("original binary was modified: %v %q", readErr, raw)
			}
			if _, statErr := os.Stat(self + ".new"); !os.IsNotExist(statErr) {
				t.Fatalf("temporary download left behind: %v", statErr)
			}
		})
	}
}

func ponytailArchive(t *testing.T, version string) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	files := map[string]string{
		"package/LICENSE":      "license",
		"package/package.json": `{"version":"` + version + `"}`,
	}
	for _, name := range []string{"ponytail", "ponytail-audit", "ponytail-debt", "ponytail-gain", "ponytail-help", "ponytail-review"} {
		files["package/skills/"+name+"/SKILL.md"] = "skill " + name
	}
	for name, body := range files {
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(body))}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestUpdatePonytailStagesAndSwaps(t *testing.T) {
	skipWindows(t)
	home := t.TempDir()
	t.Setenv("TERSIO_HOME", home)
	if err := os.MkdirAll(filepath.Join(home, "ponytail"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "ponytail", "old.txt"), []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}
	archive := ponytailArchive(t, "2.0.0")
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/latest":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"version": "2.0.0",
				"dist":    map[string]string{"tarball": server.URL + "/pkg.tgz"},
			})
		case "/pkg.tgz":
			_, _ = w.Write(archive)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	previous := ponytailLatestURL
	ponytailLatestURL = server.URL + "/latest"
	t.Cleanup(func() { ponytailLatestURL = previous })

	got, err := UpdatePonytail()
	if err != nil {
		t.Fatalf("UpdatePonytail: %v", err)
	}
	if got != "2.0.0" {
		t.Fatalf("version = %q, want 2.0.0", got)
	}
	if _, err := os.Stat(filepath.Join(home, "ponytail", "old.txt")); !os.IsNotExist(err) {
		t.Fatalf("old ponytail files survived the swap: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(home, "ponytail", "skills", "ponytail-review", "SKILL.md"))
	if err != nil || string(raw) != "skill ponytail-review" {
		t.Fatalf("skill file = %q, err %v", raw, err)
	}
	if _, err := os.Stat(filepath.Join(home, "ponytail.bak")); !os.IsNotExist(err) {
		t.Fatalf("backup left behind: %v", err)
	}
	entries, _ := os.ReadDir(home)
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".ponytail-") {
			t.Fatalf("staging directory left behind: %s", entry.Name())
		}
	}
}

func TestUpdatePonytailRejectsVersionMismatch(t *testing.T) {
	skipWindows(t)
	home := t.TempDir()
	t.Setenv("TERSIO_HOME", home)
	existing := filepath.Join(home, "ponytail", "package.json")
	if err := os.MkdirAll(filepath.Dir(existing), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(existing, []byte(`{"version":"1.0.0"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	archive := ponytailArchive(t, "1.0.0")
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/latest":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"version": "2.0.0",
				"dist":    map[string]string{"tarball": server.URL + "/pkg.tgz"},
			})
		case "/pkg.tgz":
			_, _ = w.Write(archive)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	previous := ponytailLatestURL
	ponytailLatestURL = server.URL + "/latest"
	t.Cleanup(func() { ponytailLatestURL = previous })

	if _, err := UpdatePonytail(); err == nil || !strings.Contains(err.Error(), "does not match") {
		t.Fatalf("error = %v, want version mismatch", err)
	}
	raw, err := os.ReadFile(existing)
	if err != nil || string(raw) != `{"version":"1.0.0"}` {
		t.Fatalf("existing install was modified: %v %q", err, raw)
	}
}

func TestUpdateCavemanFetchesReleaseAndRewritesTrees(t *testing.T) {
	skipWindows(t)
	home := t.TempDir()
	t.Setenv("TERSIO_HOME", home)
	statePath := filepath.Join(home, "state.json")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(statePath, []byte(`{"keep":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	userHome := t.TempDir()
	t.Setenv("HOME", userHome)
	agentDir := t.TempDir()
	t.Setenv("PI_CODING_AGENT", "true")
	t.Setenv("PI_CODING_AGENT_DIR", agentDir)
	binDir := t.TempDir()
	writeScript(t, binDir, "pi", "#!/bin/sh\n")
	writeScript(t, binDir, "omp", "#!/bin/sh\n")
	t.Setenv("PATH", binDir)
	extDir := filepath.Join(agentDir, "extensions")
	pluginExtDir := filepath.Join(userHome, ".omp", "plugins", "node_modules", "@krtclcdy", "tersio", "extensions")
	for _, dir := range []string{extDir, pluginExtDir} {
		if err := os.MkdirAll(filepath.Join(dir, "caveman"), 0o755); err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{"rule.md", "rule-ultra.md", "rule-megacave.md"} {
			if err := os.WriteFile(filepath.Join(dir, "caveman", name), []byte("old "+name), 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/latest":
			_, _ = w.Write([]byte(`{"tag_name":"v9.9.9"}`))
		case "/v9.9.9/skills/caveman/SKILL.md":
			_, _ = w.Write([]byte("full `/caveman-compress` exempt.\n"))
		case "/v9.9.9/skills/ultracave/SKILL.md":
			_, _ = w.Write([]byte("ultra body\n"))
		case "/v9.9.9/skills/megacave/SKILL.md":
			_, _ = w.Write([]byte("mega body\n"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	previousRelease, previousRaw := cavemanReleaseURL, cavemanRawBase
	cavemanReleaseURL, cavemanRawBase = server.URL+"/releases/latest", server.URL
	t.Cleanup(func() { cavemanReleaseURL, cavemanRawBase = previousRelease, previousRaw })

	got, err := UpdateCaveman()
	if err != nil {
		t.Fatalf("UpdateCaveman: %v", err)
	}
	if got != "9.9.9" {
		t.Fatalf("version = %q, want 9.9.9", got)
	}
	want := map[string]string{
		"rule.md":          "full `/caveman-compress`, where the host offers it, is exempt.\n",
		"rule-ultra.md":    "ultra body\n",
		"rule-megacave.md": "mega body\n",
	}
	for _, dir := range []string{extDir, pluginExtDir} {
		for name, body := range want {
			raw, err := os.ReadFile(filepath.Join(dir, "caveman", name))
			if err != nil || string(raw) != body {
				t.Errorf("%s/%s = %q, err %v, want %q", dir, name, raw, err, body)
			}
			backup, err := os.ReadFile(filepath.Join(dir, "caveman", name+".bak"))
			if err != nil || string(backup) != "old "+name {
				t.Errorf("%s/%s backup = %q, err %v", dir, name, backup, err)
			}
		}
	}
	rawState, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatal(err)
	}
	var state map[string]any
	if err := json.Unmarshal(rawState, &state); err != nil {
		t.Fatal(err)
	}
	if state["keep"] != true {
		t.Errorf("state lost unrelated keys: %v", state)
	}
	upstream, _ := state["cavemanUpstream"].(map[string]any)
	if upstream["tag"] != "v9.9.9" {
		t.Errorf("cavemanUpstream = %v", state["cavemanUpstream"])
	}
}

func TestUpdateCavemanLeavesTreesUntouchedOnFetchFailure(t *testing.T) {
	skipWindows(t)
	t.Setenv("TERSIO_HOME", t.TempDir())
	agentDir := t.TempDir()
	t.Setenv("PI_CODING_AGENT", "true")
	t.Setenv("PI_CODING_AGENT_DIR", agentDir)
	binDir := t.TempDir()
	writeScript(t, binDir, "pi", "#!/bin/sh\n")
	t.Setenv("PATH", binDir)
	extDir := filepath.Join(agentDir, "extensions")
	if err := os.MkdirAll(filepath.Join(extDir, "caveman"), 0o755); err != nil {
		t.Fatal(err)
	}
	original := filepath.Join(extDir, "caveman", "rule.md")
	if err := os.WriteFile(original, []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/latest":
			_, _ = w.Write([]byte(`{"tag_name":"v9.9.9"}`))
		case "/v9.9.9/skills/caveman/SKILL.md":
			_, _ = w.Write([]byte("full body\n"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	previousRelease, previousRaw := cavemanReleaseURL, cavemanRawBase
	cavemanReleaseURL, cavemanRawBase = server.URL+"/releases/latest", server.URL
	t.Cleanup(func() { cavemanReleaseURL, cavemanRawBase = previousRelease, previousRaw })

	if _, err := UpdateCaveman(); err == nil {
		t.Fatal("expected fetch failure")
	}
	raw, err := os.ReadFile(original)
	if err != nil || string(raw) != "old" {
		t.Fatalf("rule file changed after failed fetch: %v %q", err, raw)
	}
}

func TestUninstallPonytailRemovesDirectory(t *testing.T) {
	home := t.TempDir()
	t.Setenv("TERSIO_HOME", home)
	if err := os.MkdirAll(filepath.Join(home, "ponytail", "skills"), 0o755); err != nil {
		t.Fatal(err)
	}
	removed, err := UninstallPonytail()
	if err != nil || !removed {
		t.Fatalf("UninstallPonytail() = %v, %v, want removed", removed, err)
	}
	if _, err := os.Stat(filepath.Join(home, "ponytail")); !os.IsNotExist(err) {
		t.Fatalf("ponytail dir survived: %v", err)
	}
	if removed, err := UninstallPonytail(); err != nil || removed {
		t.Fatalf("second UninstallPonytail() = %v, %v, want not removed", removed, err)
	}
}

func TestUninstallCavemanRemovesRulesFromAllTrees(t *testing.T) {
	skipWindows(t)
	home := t.TempDir()
	t.Setenv("TERSIO_HOME", home)
	userHome := t.TempDir()
	t.Setenv("HOME", userHome)
	agentDir := t.TempDir()
	t.Setenv("PI_CODING_AGENT", "true")
	t.Setenv("PI_CODING_AGENT_DIR", agentDir)
	binDir := t.TempDir()
	writeScript(t, binDir, "pi", "#!/bin/sh\n")
	writeScript(t, binDir, "omp", "#!/bin/sh\n")
	t.Setenv("PATH", binDir)
	extDir := filepath.Join(agentDir, "extensions")
	pluginExtDir := filepath.Join(userHome, ".omp", "plugins", "node_modules", "@krtclcdy", "tersio", "extensions")
	for _, dir := range []string{extDir, pluginExtDir} {
		if err := os.MkdirAll(filepath.Join(dir, "caveman"), 0o755); err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{"rule.md", "rule-ultra.md", "rule-megacave.md"} {
			if err := os.WriteFile(filepath.Join(dir, "caveman", name), []byte("old"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
	removed, err := UninstallCaveman()
	if err != nil || !removed {
		t.Fatalf("UninstallCaveman() = %v, %v, want removed", removed, err)
	}
	for _, dir := range []string{extDir, pluginExtDir} {
		if _, err := os.Stat(filepath.Join(dir, "caveman")); !os.IsNotExist(err) {
			t.Fatalf("caveman dir survived in %s: %v", dir, err)
		}
	}
	removed, err = UninstallCaveman()
	if err != nil || removed {
		t.Fatalf("second UninstallCaveman() = %v, %v, want not removed", removed, err)
	}
}

func TestLatestMergesSourcesAndReportsFailure(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/npm":
			_, _ = w.Write([]byte(`{"version":"1.2.0"}`))
		case "/releases":
			_, _ = w.Write([]byte(`{"tag_name":"v1.3.0"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	t.Setenv("TERSIO_UPDATE_URL", server.URL+"/npm")
	t.Setenv("TERSIO_RELEASES_URL", server.URL+"/releases")
	if got := Latest(); got != "1.3.0" {
		t.Fatalf("Latest() = %q, want 1.3.0", got)
	}
	t.Setenv("TERSIO_UPDATE_URL", server.URL+"/missing")
	t.Setenv("TERSIO_RELEASES_URL", server.URL+"/missing")
	if got := Latest(); got != "" {
		t.Fatalf("Latest() on failure = %q, want empty", got)
	}
}
