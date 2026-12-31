package codegraph

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func fakeNpm(t *testing.T) string {
	t.Helper()
	binDir := t.TempDir()
	script := "#!/bin/sh\n" +
		"if [ \"$FAKE_CODEGRAPH_FAIL\" = \"1\" ]; then\n" +
		"  echo \"npm exploded\" >&2\n" +
		"  exit 1\n" +
		"fi\n" +
		"echo \"$*\" >> \"$FAKE_CODEGRAPH_LOG\"\n" +
		"prefix=\"\"\n" +
		"prev=\"\"\n" +
		"for arg in \"$@\"; do\n" +
		"  if [ \"$prev\" = \"--prefix\" ]; then prefix=\"$arg\"; fi\n" +
		"  prev=\"$arg\"\n" +
		"done\n" +
		"root=\"$prefix/node_modules/@colbymchenry/codegraph-$FAKE_CODEGRAPH_TARGET\"\n" +
		"mkdir -p \"$root/lib/dist\"\n" +
		"printf 'module.exports = {};\\n' > \"$root/lib/dist/index.js\"\n" +
		"printf '{\"name\":\"@colbymchenry/codegraph-%s\",\"version\":\"%s\"}\\n' \"$FAKE_CODEGRAPH_TARGET\" \"$FAKE_CODEGRAPH_VERSION\" > \"$root/package.json\"\n" +
		"printf '#!/bin/sh\\nexit 0\\n' > \"$root/node\"\n" +
		"chmod +x \"$root/node\"\n"
	if err := os.WriteFile(filepath.Join(binDir, "npm"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return binDir
}

func TestInstallVersionRunsNpmAndVerifiesBundle(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fake npm shell script is POSIX-only")
	}
	_, tersioHome := isolate(t)
	fakeNpm(t)
	logPath := filepath.Join(t.TempDir(), "npm.log")
	t.Setenv("FAKE_CODEGRAPH_LOG", logPath)
	t.Setenv("FAKE_CODEGRAPH_TARGET", testTarget())
	t.Setenv("FAKE_CODEGRAPH_VERSION", "9.9.9")
	t.Setenv("TERSIO_CODEGRAPH_REGISTRY", "https://mirror.example/npm")

	installed, err := InstallVersion("")
	if err != nil {
		t.Fatalf("InstallVersion() error = %v", err)
	}
	if installed != "9.9.9" {
		t.Fatalf("InstallVersion() = %q, want 9.9.9", installed)
	}
	if got := InstalledVersion(); got != "9.9.9" {
		t.Fatalf("InstalledVersion() = %q, want 9.9.9", got)
	}
	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	log := string(raw)
	for _, want := range []string{
		"--registry=https://mirror.example/npm",
		"@colbymchenry/codegraph-" + testTarget() + "@latest",
	} {
		if !strings.Contains(log, want) {
			t.Fatalf("npm log missing %q:\n%s", want, log)
		}
	}
	bundle := filepath.Join(tersioHome, "codegraph", "bundles", testTarget()+"-9.9.9")
	if _, err := os.Stat(filepath.Join(bundle, "lib", "dist", "index.js")); err != nil {
		t.Fatalf("installed bundle missing entry: %v", err)
	}
	linesBefore := strings.Count(log, "\n")
	if _, err := InstallVersion("9.9.9"); err != nil {
		t.Fatalf("InstallVersion(existing) error = %v", err)
	}
	raw, err = os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Count(string(raw), "\n"); got != linesBefore {
		t.Fatalf("existing bundle re-ran npm: %d lines, want %d", got, linesBefore)
	}
}

func TestInstallVersionSurfacesNpmFailure(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fake npm shell script is POSIX-only")
	}
	_, tersioHome := isolate(t)
	fakeNpm(t)
	t.Setenv("FAKE_CODEGRAPH_LOG", filepath.Join(t.TempDir(), "npm.log"))
	t.Setenv("FAKE_CODEGRAPH_TARGET", testTarget())
	t.Setenv("FAKE_CODEGRAPH_VERSION", "9.9.9")
	t.Setenv("FAKE_CODEGRAPH_FAIL", "1")
	_, err := InstallVersion("")
	if err == nil || !strings.Contains(err.Error(), "npm install failed") || !strings.Contains(err.Error(), "npm exploded") {
		t.Fatalf("InstallVersion() error = %v, want npm failure details", err)
	}
	if _, err := os.Stat(filepath.Join(tersioHome, "codegraph", "bundles", testTarget()+"-9.9.9")); !os.IsNotExist(err) {
		t.Fatalf("failed install left a bundle: %v", err)
	}
}
