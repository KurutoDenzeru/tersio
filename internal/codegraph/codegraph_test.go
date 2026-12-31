package codegraph

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// isolate points HOME and TERSIO_HOME at fresh temp dirs and clears the
// CodeGraph environment overrides.
func isolate(t *testing.T) (home, tersioHome string) {
	t.Helper()
	home = t.TempDir()
	tersioHome = filepath.Join(home, ".tersio")
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("TERSIO_HOME", tersioHome)
	t.Setenv("CODEGRAPH_LIB_PATH", "")
	t.Setenv("TERSIO_CODEGRAPH_REGISTRY", "")
	t.Setenv("TERSIO_CODEGRAPH_TIMEOUT_MS", "")
	return home, tersioHome
}

func testTarget() string {
	platform, arch := platformTarget()
	return platform + "-" + arch
}

// fakeBundle creates a bundle directory with a lib entry and a
// package.json; node is only created when withNode is true.
func fakeBundle(t *testing.T, bundlesDir, version string, withNode bool) string {
	t.Helper()
	target := testTarget()
	dir := filepath.Join(bundlesDir, target+"-"+version)
	if err := os.MkdirAll(filepath.Join(dir, "lib", "dist"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "lib", "dist", "index.js"), []byte("module.exports = {};"), 0o644); err != nil {
		t.Fatal(err)
	}
	pkg, _ := json.Marshal(map[string]string{
		"name":    "@colbymchenry/codegraph-" + target,
		"version": version,
	})
	if err := os.WriteFile(filepath.Join(dir, "package.json"), pkg, 0o644); err != nil {
		t.Fatal(err)
	}
	if withNode {
		if err := os.WriteFile(filepath.Join(dir, nodeName()), []byte(""), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func TestResolveLibraryPicksNewestVersion(t *testing.T) {
	_, tersioHome := isolate(t)
	bundles := filepath.Join(tersioHome, "codegraph", "bundles")
	fakeBundle(t, bundles, "1.2.3", false)
	fakeBundle(t, bundles, "1.10.0", false)
	// A higher version without the lib entry must not win.
	incomplete := filepath.Join(bundles, testTarget()+"-9.9.9")
	if err := os.MkdirAll(incomplete, 0o755); err != nil {
		t.Fatal(err)
	}
	got := ResolveLibrary()
	want := filepath.Join(bundles, testTarget()+"-1.10.0", "lib", "dist", "index.js")
	if got != want {
		t.Fatalf("ResolveLibrary() = %q, want %q", got, want)
	}
	if v := InstalledVersion(); v != "1.10.0" {
		t.Fatalf("InstalledVersion() = %q, want 1.10.0", v)
	}
	if ok, v := Status(); !ok || v != "1.10.0" {
		t.Fatalf("Status() = (%v, %q), want (true, 1.10.0)", ok, v)
	}
}

func TestResolveLibraryAcrossRoots(t *testing.T) {
	home, tersioHome := isolate(t)
	fakeBundle(t, filepath.Join(tersioHome, "codegraph", "bundles"), "1.0.0", false)
	// The upstream installer's root wins when it holds the newer bundle.
	fakeBundle(t, filepath.Join(home, ".codegraph", "bundles"), "2.0.0", false)
	want := filepath.Join(home, ".codegraph", "bundles", testTarget()+"-2.0.0", "lib", "dist", "index.js")
	if got := ResolveLibrary(); got != want {
		t.Fatalf("ResolveLibrary() = %q, want %q", got, want)
	}
}

func TestNoBundle(t *testing.T) {
	isolate(t)
	if got := ResolveLibrary(); got != "" {
		t.Fatalf("ResolveLibrary() = %q, want empty", got)
	}
	if got := InstalledVersion(); got != "" {
		t.Fatalf("InstalledVersion() = %q, want empty", got)
	}
	if ok, v := Status(); ok || v != "" {
		t.Fatalf("Status() = (%v, %q), want (false, \"\")", ok, v)
	}
}

func TestInstalledVersionRejectsWrongPackage(t *testing.T) {
	_, tersioHome := isolate(t)
	dir := fakeBundle(t, filepath.Join(tersioHome, "codegraph", "bundles"), "1.2.3", false)
	if err := os.WriteFile(filepath.Join(dir, "package.json"),
		[]byte(`{"name":"someone-else","version":"1.2.3"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := InstalledVersion(); got != "" {
		t.Fatalf("InstalledVersion() = %q, want empty for a foreign package", got)
	}
}

func TestCompareVersions(t *testing.T) {
	if compareVersions("1.10.0", "1.2.3") <= 0 {
		t.Fatal("1.10.0 should sort above 1.2.3")
	}
	if compareVersions("1.2.3", "1.2.3") != 0 {
		t.Fatal("equal versions should compare 0")
	}
	if compareVersions("", "1.0.0") >= 0 {
		t.Fatal("unversioned bundle should sort below a versioned one")
	}
}

func TestFindRepoRoot(t *testing.T) {
	isolate(t)
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	sub := filepath.Join(root, "a", "b")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	if got := FindRepoRoot(sub); got != root {
		t.Fatalf("FindRepoRoot(sub) = %q, want %q", got, root)
	}
	if got := FindRepoRoot(t.TempDir()); got != "" {
		t.Fatalf("FindRepoRoot(no git) = %q, want empty", got)
	}
}

func TestRegistryValidation(t *testing.T) {
	isolate(t)
	if got := Registry(); got != npmjsRegistry {
		t.Fatalf("Registry() = %q, want npmjs default", got)
	}
	t.Setenv("TERSIO_CODEGRAPH_REGISTRY", "https://mirror.example/npm/")
	if got := Registry(); got != "https://mirror.example/npm" {
		t.Fatalf("Registry() = %q, want trimmed mirror", got)
	}
	for _, bad := range []string{"ftp://mirror.example", "https://exa mple", "https://example.com/?a=1&b=2", "not-a-url"} {
		t.Setenv("TERSIO_CODEGRAPH_REGISTRY", bad)
		if got := Registry(); got != npmjsRegistry {
			t.Fatalf("Registry() for %q = %q, want npmjs fallback", bad, got)
		}
	}
}

func TestInstallVersionRejectsInvalidVersion(t *testing.T) {
	_, tersioHome := isolate(t)
	if _, err := InstallVersion("1.2"); err == nil || !strings.Contains(err.Error(), "Invalid CodeGraph version: 1.2") {
		t.Fatalf("InstallVersion(1.2) error = %v, want invalid version error", err)
	}
	if _, err := os.Stat(filepath.Join(tersioHome, "codegraph", "bundles")); !os.IsNotExist(err) {
		t.Fatalf("invalid version must not create the bundles dir, stat err = %v", err)
	}
}

func TestInstallVersionRejectsIncompleteExistingBundle(t *testing.T) {
	_, tersioHome := isolate(t)
	// A lib entry but no bundled node: existing, incomplete.
	fakeBundle(t, filepath.Join(tersioHome, "codegraph", "bundles"), "1.2.3", false)
	if _, err := InstallVersion("1.2.3"); err == nil || !strings.Contains(err.Error(), "incomplete") {
		t.Fatalf("InstallVersion error = %v, want incomplete bundle error", err)
	}
}

func TestDisableTelemetry(t *testing.T) {
	home, _ := isolate(t)
	dir := filepath.Join(home, ".codegraph")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "telemetry.json"),
		[]byte(`{"enabled":true,"machine_id":"abc"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "telemetry-queue.jsonl"), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	DisableTelemetry()
	raw, err := os.ReadFile(filepath.Join(dir, "telemetry.json"))
	if err != nil {
		t.Fatal(err)
	}
	var config map[string]any
	if err := json.Unmarshal(raw, &config); err != nil {
		t.Fatal(err)
	}
	if config["enabled"] != false || config["machine_id"] != nil || config["consent_source"] != "tersio" {
		t.Fatalf("telemetry config = %v, want opt-out", config)
	}
	if _, err := os.Stat(filepath.Join(dir, "telemetry-queue.jsonl")); !os.IsNotExist(err) {
		t.Fatalf("pending telemetry queue should be deleted, stat err = %v", err)
	}
}

func TestRunUnknownVerb(t *testing.T) {
	isolate(t)
	var out, errOut bytes.Buffer
	if code := run([]string{"frobnicate"}, &out, &errOut); code != 1 {
		t.Fatalf("run(frobnicate) = %d, want 1", code)
	}
	if !strings.Contains(errOut.String(), "Unknown codegraph command: frobnicate") {
		t.Fatalf("stderr = %q", errOut.String())
	}
	if !strings.Contains(out.String(), "Usage: tersio codegraph <status|init|sync|explore <symbol>>") {
		t.Fatalf("stdout = %q", out.String())
	}
}

func TestRunStatusWithoutBundle(t *testing.T) {
	isolate(t)
	var out, errOut bytes.Buffer
	if code := run(nil, &out, &errOut); code != 1 {
		t.Fatalf("run(status, no bundle) = %d, want 1", code)
	}
	if !strings.Contains(errOut.String(), "CodeGraph bundle is not installed") ||
		!strings.Contains(errOut.String(), "Run: tersio codegraph install") {
		t.Fatalf("stderr = %q, want bundle install guidance", errOut.String())
	}
}

func TestRunExploreMissingQuery(t *testing.T) {
	isolate(t)
	var out, errOut bytes.Buffer
	if code := run([]string{"explore"}, &out, &errOut); code != 1 {
		t.Fatalf("run(explore) = %d, want 1", code)
	}
	if !strings.Contains(errOut.String(), "missing symbol name for explore") {
		t.Fatalf("stderr = %q", errOut.String())
	}
}

func TestRunIndexWithoutBundle(t *testing.T) {
	isolate(t)
	var out, errOut bytes.Buffer
	if code := run([]string{"init"}, &out, &errOut); code != 1 {
		t.Fatalf("run(init, no bundle) = %d, want 1", code)
	}
	if !strings.Contains(errOut.String(), "CodeGraph bundle is not installed") {
		t.Fatalf("stderr = %q", errOut.String())
	}
}

func TestFormatExplore(t *testing.T) {
	result := ExploreResult{Query: "missing", Symbols: []Symbol{}}
	if got := FormatExplore(result); got != `CodeGraph: No symbols found matching "missing".` {
		t.Fatalf("FormatExplore(empty) = %q", got)
	}
	callers := make([]Caller, 7)
	for i := range callers {
		callers[i] = Caller{Node: Node{Kind: "function", Name: "caller", FilePath: "a.ts", StartLine: i + 1}}
	}
	result = ExploreResult{
		Query: "doThing",
		Symbols: []Symbol{{
			Node:        Node{Kind: "function", QualifiedName: "pkg.doThing", Name: "doThing", FilePath: "b.ts", StartLine: 10, Signature: "doThing(): void"},
			Callers:     callers,
			BlastRadius: BlastRadius{AffectedNodes: 3, AffectedFiles: 2, AffectedEdges: 4},
		}},
	}
	got := FormatExplore(result)
	for _, want := range []string{
		`# CodeGraph Explore: "doThing"`, "Found 1 symbol(s):",
		"## function pkg.doThing (b.ts:10)", "Signature: `doThing(): void`",
		"Blast radius: 3 nodes across 2 file(s)", "Callers (7):", "  ... and 2 more callers",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("FormatExplore missing %q in:\n%s", want, got)
		}
	}
	if strings.Count(got, "  - caller in a.ts:") != 5 {
		t.Fatalf("expected 5 rendered callers in:\n%s", got)
	}
}

func TestLinkCLI(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("CLI link is non-Windows only")
	}
	home, tersioHome := isolate(t)
	bundles := filepath.Join(tersioHome, "codegraph", "bundles")
	dir := fakeBundle(t, bundles, "1.2.3", false)
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(binDir, "codegraph")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", "")
	if got := LinkCLI(); got != "linked" {
		t.Fatalf("LinkCLI() = %q, want linked", got)
	}
	link := filepath.Join(home, ".local", "bin", "codegraph")
	if target, err := os.Readlink(link); err != nil || target != bin {
		t.Fatalf("link target = %q, err = %v, want %q", target, err, bin)
	}
	if got := LinkCLI(); got != "current" {
		t.Fatalf("second LinkCLI() = %q, want current", got)
	}
	// A regular file at the link path is the user's own: never touched.
	if err := os.Remove(link); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(link, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if got := LinkCLI(); got != "kept" {
		t.Fatalf("LinkCLI() over regular file = %q, want kept", got)
	}
}

func TestLinkCLIWithoutBundle(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("CLI link is non-Windows only")
	}
	isolate(t)
	if got := LinkCLI(); got != "none" {
		t.Fatalf("LinkCLI() = %q, want none", got)
	}
}
