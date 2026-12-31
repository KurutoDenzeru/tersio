// Package codegraph ports the TypeScript CodeGraph integration
// (cli/codegraph.ts, cli/codegraph-bundle.ts, extensions/codegraph/*) to Go.
//
// Bundles are platform-specific npm packages
// (@colbymchenry/codegraph-<platform>-<arch>) installed under
// <tersioHome>/codegraph/bundles/<target>-<version>/ by InstallVersion,
// verified with a smoke test against the bundle's own Node runtime, and
// resolved newest-first across Tersio's bundle root and the upstream
// installer's ~/.codegraph/bundles. The CLI verbs (status, init/index,
// sync, explore/query) drive the bundle's SDK through its bundled Node
// binary with JSON exchanged on stdin/stdout; there is deliberately no
// watch verb — watching lives in agent sessions, not in this process.
package codegraph

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/KurutoDenzeru/tersio/internal/config"
)

const upstreamPackage = "@colbymchenry/codegraph"

var versionPattern = regexp.MustCompile(`^\d+\.\d+\.\d+$`)

// Dir is the CodeGraph directory under the Tersio home.
func Dir() string { return filepath.Join(config.Home(), "codegraph") }

// homeDir is the user's home directory, or "" when it cannot be determined.
func homeDir() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return home
}

// platformTarget maps runtime.GOOS/GOARCH onto the upstream bundle naming:
// linux/darwin/win32 and x64/arm64.
func platformTarget() (platform, arch string) {
	switch runtime.GOOS {
	case "linux":
		platform = "linux"
	case "darwin":
		platform = "darwin"
	case "windows":
		platform = "win32"
	default:
		platform = runtime.GOOS
	}
	switch runtime.GOARCH {
	case "amd64":
		arch = "x64"
	case "arm64":
		arch = "arm64"
	default:
		arch = runtime.GOARCH
	}
	return platform, arch
}

func supportedPlatform() bool {
	platform, arch := platformTarget()
	switch platform {
	case "linux", "darwin", "win32":
	default:
		return false
	}
	return arch == "x64" || arch == "arm64"
}

// TersioBundleRoot is the folder Tersio itself installs bundles into: the
// only one whose CLI links Tersio may replace.
func TersioBundleRoot() string {
	return filepath.Join(config.Home(), "codegraph", "bundles")
}

// BundleRoots are the folders a bundle is resolved from: Tersio's own
// install, then the upstream installer's.
func BundleRoots() []string {
	roots := []string{TersioBundleRoot()}
	if home := homeDir(); home != "" {
		roots = append(roots, filepath.Join(home, ".codegraph", "bundles"))
	}
	return roots
}

func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

// parseLeadingInt mirrors Number.parseInt(part, 10) || 0: leading digits
// only, 0 when there are none.
func parseLeadingInt(part string) int {
	i := 0
	for i < len(part) && part[i] >= '0' && part[i] <= '9' {
		i++
	}
	if i == 0 {
		return 0
	}
	n, err := strconv.Atoi(part[:i])
	if err != nil {
		return 0
	}
	return n
}

// compareVersions orders dotted numeric versions component by component.
func compareVersions(a, b string) int {
	pa := strings.Split(a, ".")
	pb := strings.Split(b, ".")
	for i := 0; i < max(len(pa), len(pb)); i++ {
		var va, vb int
		if i < len(pa) {
			va = parseLeadingInt(pa[i])
		}
		if i < len(pb) {
			vb = parseLeadingInt(pb[i])
		}
		if va != vb {
			return va - vb
		}
	}
	return 0
}

// newestBundledLibrary returns the lib entry of the highest-versioned
// <target> or <target>-<version> directory in bundlesDir that actually
// contains lib/dist/index.js, or "" when none does.
func newestBundledLibrary(bundlesDir, target string) string {
	entries, err := os.ReadDir(bundlesDir)
	if err != nil {
		return ""
	}
	type candidate struct {
		lib     string
		version string
	}
	var candidates []candidate
	for _, entry := range entries {
		name := entry.Name()
		if name != target && !strings.HasPrefix(name, target+"-") {
			continue
		}
		version := ""
		if len(name) > len(target) {
			version = name[len(target)+1:]
		}
		lib := filepath.Join(bundlesDir, name, "lib", "dist", "index.js")
		if exists(lib) {
			candidates = append(candidates, candidate{lib: lib, version: version})
		}
	}
	if len(candidates) == 0 {
		return ""
	}
	best := candidates[0]
	for _, c := range candidates[1:] {
		if compareVersions(c.version, best.version) > 0 {
			best = c
		}
	}
	return best.lib
}

// ResolveLibrary locates the CodeGraph bundle library: a custom
// CODEGRAPH_LIB_PATH must be the bundle's entry point, otherwise the
// newest bundled library across BundleRoots wins. "" when there is none.
func ResolveLibrary() string {
	if custom := os.Getenv("CODEGRAPH_LIB_PATH"); custom != "" &&
		strings.HasSuffix(custom, filepath.Join("lib", "dist", "index.js")) && exists(custom) {
		return custom
	}
	platform, arch := platformTarget()
	target := platform + "-" + arch
	var best string
	bestVersion := ""
	for _, root := range BundleRoots() {
		lib := newestBundledLibrary(root, target)
		if lib == "" {
			continue
		}
		// The entry is <bundle>/lib/dist/index.js; the bundle directory
		// name carries the version.
		bundle := filepath.Base(filepath.Dir(filepath.Dir(filepath.Dir(lib))))
		version := ""
		if len(bundle) > len(target) {
			version = bundle[len(target)+1:]
		}
		if best == "" || compareVersions(version, bestVersion) > 0 {
			best, bestVersion = lib, version
		}
	}
	return best
}

// InstalledVersion is the version of the resolved bundle, from its own
// package.json; "" when there is none or it is not CodeGraph's.
func InstalledVersion() string {
	lib := ResolveLibrary()
	if lib == "" {
		return ""
	}
	// The entry is <bundle>/lib/dist/index.js, so the bundle's package.json
	// sits two levels above lib/.
	pkgFile := filepath.Join(filepath.Dir(lib), "..", "..", "package.json")
	raw, err := os.ReadFile(pkgFile)
	if err != nil {
		return ""
	}
	var pkg struct {
		Name    string `json:"name"`
		Version string `json:"version"`
	}
	if err := json.Unmarshal(raw, &pkg); err != nil {
		return ""
	}
	if !strings.HasPrefix(pkg.Name, upstreamPackage) || pkg.Version == "" {
		return ""
	}
	return pkg.Version
}

// Status reports whether a bundle is installed and which version.
func Status() (bool, string) {
	if version := InstalledVersion(); version != "" {
		return true, version
	}
	return false, ""
}

// BinaryPath is the bundled CodeGraph CLI path, or "" when no bundle is installed.
func BinaryPath() string {
	lib := ResolveLibrary()
	if lib == "" {
		return ""
	}
	bin := filepath.Join(bundleRootFor(lib), "bin", "codegraph")
	if !exists(bin) {
		return ""
	}
	return bin
}

func absClean(path string) string {
	if !filepath.IsAbs(path) {
		if cwd, err := os.Getwd(); err == nil {
			path = filepath.Join(cwd, path)
		}
	}
	return filepath.Clean(path)
}

// FindRepoRoot is the git repository root at or above start, or "" when
// there is none. The home directory and the filesystem root are never
// treated as projects: indexing them would walk the user's whole disk.
func FindRepoRoot(start string) string {
	if start == "" {
		start, _ = os.Getwd()
	}
	home := absClean(homeDir())
	dir := absClean(start)
	for {
		if exists(filepath.Join(dir, ".git")) {
			if dir == home || filepath.Dir(dir) == dir {
				return ""
			}
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return ""
		}
		dir = parent
	}
}

func requireRepoRoot(projectRoot string) (string, error) {
	root := FindRepoRoot(projectRoot)
	if root == "" {
		return "", fmt.Errorf("CodeGraph needs a git repository at or above %s; none found.", projectRoot)
	}
	return root, nil
}

// syncMode is the configured codegraphSync mode (live, 5m, 15m, 1h or
// manual), falling back to "live" for missing or invalid values.
func syncMode() string {
	mode := config.Load().String("codegraphSync", "", "live")
	if !config.Valid(mode, config.CodegraphSyncModes) {
		return "live"
	}
	return mode
}

// Stats mirrors the upstream CodeGraphStats shape.
type Stats struct {
	NodeCount       int64            `json:"nodeCount"`
	EdgeCount       int64            `json:"edgeCount"`
	FileCount       int64            `json:"fileCount"`
	NodesByKind     map[string]int64 `json:"nodesByKind,omitempty"`
	EdgesByKind     map[string]int64 `json:"edgesByKind,omitempty"`
	FilesByLanguage map[string]int64 `json:"filesByLanguage,omitempty"`
	DBSizeBytes     int64            `json:"dbSizeBytes"`
	WALSizeBytes    int64            `json:"walSizeBytes"`
	LastUpdated     int64            `json:"lastUpdated"`
}

// CodeGraphStatus mirrors the upstream CodeGraphStatus shape.
type CodeGraphStatus struct {
	Initialized     bool             `json:"initialized"`
	NodesByKind     map[string]int64 `json:"nodesByKind,omitempty"`
	FilesByLanguage map[string]int64 `json:"filesByLanguage,omitempty"`
	NodeCount       int64            `json:"nodeCount"`
	EdgeCount       int64            `json:"edgeCount"`
	FileCount       int64            `json:"fileCount"`
	DBSizeBytes     int64            `json:"dbSizeBytes"`
	IsWatching      bool             `json:"isWatching"`
	IsIndexing      bool             `json:"isIndexing"`
	LastUpdated     int64            `json:"lastUpdated,omitempty"`
	Error           string           `json:"error,omitempty"`
}

// Node mirrors the upstream graph node shape.
type Node struct {
	ID            string `json:"id"`
	Kind          string `json:"kind"`
	Name          string `json:"name"`
	QualifiedName string `json:"qualifiedName,omitempty"`
	FilePath      string `json:"filePath"`
	Language      string `json:"language,omitempty"`
	StartLine     int    `json:"startLine"`
	EndLine       int    `json:"endLine"`
	StartColumn   int    `json:"startColumn"`
	EndColumn     int    `json:"endColumn"`
	Docstring     string `json:"docstring,omitempty"`
	Signature     string `json:"signature,omitempty"`
}

// Edge mirrors the upstream graph edge shape.
type Edge struct {
	Source string `json:"source"`
	Target string `json:"target"`
	Kind   string `json:"kind"`
	Line   int    `json:"line,omitempty"`
	Column int    `json:"column,omitempty"`
}

// Caller is one caller of a node, with the edge that connects them.
type Caller struct {
	Node Node `json:"node"`
	Edge Edge `json:"edge"`
}

// BlastRadius summarises the impact of a symbol.
type BlastRadius struct {
	AffectedNodes int `json:"affectedNodes"`
	AffectedFiles int `json:"affectedFiles"`
	AffectedEdges int `json:"affectedEdges"`
}

// Symbol is one explored symbol with its callers and blast radius.
type Symbol struct {
	Node        Node        `json:"node"`
	Callers     []Caller    `json:"callers"`
	BlastRadius BlastRadius `json:"blastRadius"`
}

// ExploreResult is the result of exploring a symbol or query.
type ExploreResult struct {
	Query   string   `json:"query"`
	Symbols []Symbol `json:"symbols"`
}

// FormatExplore renders an explore answer exactly as the TS CLI did: the
// first five callers are shown, the rest are counted.
func FormatExplore(result ExploreResult) string {
	if len(result.Symbols) == 0 {
		return fmt.Sprintf("CodeGraph: No symbols found matching %q.", result.Query)
	}
	var lines []string
	lines = append(lines, fmt.Sprintf("# CodeGraph Explore: %q", result.Query))
	lines = append(lines, fmt.Sprintf("Found %d symbol(s):", len(result.Symbols)))
	for _, symbol := range result.Symbols {
		node := symbol.Node
		name := node.QualifiedName
		if name == "" {
			name = node.Name
		}
		lines = append(lines, fmt.Sprintf("\n## %s %s (%s:%d)", node.Kind, name, node.FilePath, node.StartLine))
		if node.Signature != "" {
			lines = append(lines, fmt.Sprintf("Signature: `%s`", node.Signature))
		}
		lines = append(lines, fmt.Sprintf("Blast radius: %d nodes across %d file(s)",
			symbol.BlastRadius.AffectedNodes, symbol.BlastRadius.AffectedFiles))
		if len(symbol.Callers) == 0 {
			lines = append(lines, "No direct callers recorded in graph.")
			continue
		}
		lines = append(lines, fmt.Sprintf("Callers (%d):", len(symbol.Callers)))
		for _, caller := range symbol.Callers[:min(len(symbol.Callers), 5)] {
			callerName := caller.Node.QualifiedName
			if callerName == "" {
				callerName = caller.Node.Name
			}
			lines = append(lines, fmt.Sprintf("  - %s in %s:%d", callerName, caller.Node.FilePath, caller.Node.StartLine))
		}
		if len(symbol.Callers) > 5 {
			lines = append(lines, fmt.Sprintf("  ... and %d more callers", len(symbol.Callers)-5))
		}
	}
	return strings.Join(lines, "\n")
}

// watcherStatus is the fresh, aggregated watcher state written by a
// session under <tersioHome>/codegraph/status.
type watcherStatus struct {
	isWatching bool
	isIndexing bool
	err        string
	ok         bool
}

// readWatcherStatus reads the watcher status files for root, keeping only
// entries stamped within the last 20 seconds (and at most 5 seconds in
// the future), as the TS status-file reader did.
func readWatcherStatus(root string) watcherStatus {
	resolved := root
	if real, err := filepath.EvalSymlinks(root); err == nil {
		resolved = real
	} else {
		resolved = absClean(root)
	}
	sum := sha256.Sum256([]byte(resolved))
	prefix := hex.EncodeToString(sum[:]) + "-"
	dir := filepath.Join(config.Home(), "codegraph", "status")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return watcherStatus{}
	}
	now := time.Now().UnixMilli()
	out := watcherStatus{}
	latestErrorAt := int64(-1)
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasPrefix(name, prefix) || !strings.HasSuffix(name, ".json") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			continue
		}
		var stored struct {
			UpdatedAt  *int64  `json:"updatedAt"`
			IsWatching *bool   `json:"isWatching"`
			IsIndexing *bool   `json:"isIndexing"`
			Error      *string `json:"error"`
		}
		if err := json.Unmarshal(raw, &stored); err != nil ||
			stored.UpdatedAt == nil || stored.IsWatching == nil || stored.IsIndexing == nil {
			continue
		}
		if *stored.UpdatedAt < now-20_000 || *stored.UpdatedAt > now+5_000 {
			continue
		}
		out.ok = true
		out.isWatching = out.isWatching || *stored.IsWatching
		out.isIndexing = out.isIndexing || *stored.IsIndexing
		if stored.Error != nil && *stored.UpdatedAt >= latestErrorAt {
			latestErrorAt = *stored.UpdatedAt
			out.err = *stored.Error
		}
	}
	return out
}

// GetStatus reports the operational status of the index for the
// repository holding projectRoot. A missing bundle or a missing index is
// reported in the Status, not as an error, mirroring the TS status path;
// only a driver failure surfaces as Status.Error.
func GetStatus(projectRoot string) CodeGraphStatus {
	if ResolveLibrary() == "" {
		root := FindRepoRoot(projectRoot)
		if root == "" {
			root = projectRoot
		}
		observed := readWatcherStatus(root)
		if observed.ok && observed.isIndexing {
			return CodeGraphStatus{IsIndexing: true, IsWatching: observed.isWatching}
		}
		if observed.ok && observed.err != "" {
			return CodeGraphStatus{Error: observed.err, IsWatching: observed.isWatching, IsIndexing: observed.isIndexing}
		}
		return CodeGraphStatus{Error: "CodeGraph bundle is not installed. Run: tersio codegraph install"}
	}
	root := FindRepoRoot(projectRoot)
	if root == "" {
		return CodeGraphStatus{}
	}
	observed := readWatcherStatus(root)
	if !exists(filepath.Join(root, ".codegraph", "codegraph.db")) {
		status := CodeGraphStatus{IsWatching: observed.isWatching, IsIndexing: observed.isIndexing}
		if observed.ok && observed.err != "" {
			status.Error = observed.err
		}
		return status
	}
	stats, err := driverStatus(root)
	if err != nil {
		return CodeGraphStatus{Error: err.Error(), IsWatching: observed.isWatching, IsIndexing: observed.isIndexing}
	}
	status := CodeGraphStatus{
		Initialized:     true,
		NodeCount:       stats.NodeCount,
		EdgeCount:       stats.EdgeCount,
		FileCount:       stats.FileCount,
		NodesByKind:     stats.NodesByKind,
		FilesByLanguage: stats.FilesByLanguage,
		DBSizeBytes:     stats.DBSizeBytes,
		LastUpdated:     stats.LastUpdated,
		IsWatching:      observed.isWatching,
		IsIndexing:      observed.isIndexing,
	}
	return status
}

// Index builds the index for the repository holding projectRoot and
// returns the resulting stats.
func Index(projectRoot string) (Stats, error) {
	if ResolveLibrary() == "" {
		return Stats{}, fmt.Errorf("CodeGraph bundle is not installed. Run: tersio codegraph install")
	}
	root, err := requireRepoRoot(projectRoot)
	if err != nil {
		return Stats{}, err
	}
	return driverIndex(root)
}

// Sync brings the index for the repository holding projectRoot up to
// date and returns the resulting stats, or nil when there is no index to
// sync against.
func Sync(projectRoot string) (*Stats, error) {
	if ResolveLibrary() == "" {
		return nil, fmt.Errorf("CodeGraph bundle is not installed. Run: tersio codegraph install")
	}
	root, err := requireRepoRoot(projectRoot)
	if err != nil {
		return nil, err
	}
	return driverSync(root)
}

// Explore looks up a symbol across the repository holding projectRoot.
func Explore(query, projectRoot string) (ExploreResult, error) {
	if ResolveLibrary() == "" {
		return ExploreResult{}, fmt.Errorf("CodeGraph bundle is not installed. Run: tersio codegraph install")
	}
	root, err := requireRepoRoot(projectRoot)
	if err != nil {
		return ExploreResult{}, err
	}
	return driverExplore(query, root)
}

// Run is the `tersio codegraph` command: status (default), init/index,
// sync, and explore/query <symbol>. It returns the process exit code.
func Run(args []string) int {
	return run(args, os.Stdout, os.Stderr)
}

func run(args []string, stdout, stderr io.Writer) int {
	sub := "status"
	if len(args) > 0 {
		sub = args[0]
	}
	projectRoot, err := os.Getwd()
	if err != nil {
		projectRoot = "."
	}

	switch sub {
	case "status":
		status := GetStatus(projectRoot)
		if status.Error != "" {
			fmt.Fprintf(stderr, "CodeGraph error: %s\n", status.Error)
			return 1
		}
		if status.Initialized {
			fmt.Fprintf(stdout, "CodeGraph Status for %s:\n", projectRoot)
			fmt.Fprintf(stdout, "  Nodes: %d\n", status.NodeCount)
			fmt.Fprintf(stdout, "  Edges: %d\n", status.EdgeCount)
			fmt.Fprintf(stdout, "  Files: %d\n", status.FileCount)
			fmt.Fprintf(stdout, "  DB Size: %.1f KB\n", float64(status.DBSizeBytes)/1024)
			fmt.Fprintf(stdout, "  Sync mode: %s\n", syncMode())
			if status.IsIndexing {
				fmt.Fprintln(stdout, "  State: indexing in progress")
			}
		} else if status.IsIndexing {
			fmt.Fprintf(stdout, "CodeGraph is building its first index for %s. Check back shortly.\n", projectRoot)
		} else {
			fmt.Fprintf(stdout, "CodeGraph is not initialized in %s. Run 'tersio codegraph init' or start an agent session.\n", projectRoot)
		}
		return 0

	case "init", "index":
		fmt.Fprintf(stdout, "Indexing %s...\n", projectRoot)
		stats, err := Index(projectRoot)
		if err != nil {
			fmt.Fprintf(stderr, "CodeGraph error: %s\n", err)
			return 1
		}
		fmt.Fprintf(stdout, "Index complete: %d nodes, %d edges, %d files.\n",
			stats.NodeCount, stats.EdgeCount, stats.FileCount)
		return 0

	case "sync":
		fmt.Fprintf(stdout, "Syncing dirty files in %s...\n", projectRoot)
		stats, err := Sync(projectRoot)
		if err != nil {
			fmt.Fprintf(stderr, "CodeGraph error: %s\n", err)
			return 1
		}
		if stats != nil {
			fmt.Fprintf(stdout, "Sync complete: %d nodes across %d files.\n", stats.NodeCount, stats.FileCount)
		} else {
			fmt.Fprintln(stdout, "Sync complete.")
		}
		return 0

	case "explore", "query":
		if len(args) < 2 || args[1] == "" {
			fmt.Fprintln(stderr, "Error: missing symbol name for explore. Usage: tersio codegraph explore <symbol>")
			return 1
		}
		result, err := Explore(args[1], projectRoot)
		if err != nil {
			fmt.Fprintf(stderr, "CodeGraph error: %s\n", err)
			return 1
		}
		fmt.Fprintln(stdout, FormatExplore(result))
		return 0
	}

	fmt.Fprintf(stderr, "Unknown codegraph command: %s\n", sub)
	fmt.Fprintln(stdout, "Usage: tersio codegraph <status|init|sync|explore <symbol>>")
	return 1
}
