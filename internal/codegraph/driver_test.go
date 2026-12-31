package codegraph

import (
	"bytes"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

const fakeSDK = `
module.exports = { CodeGraph: class {
  static async init() { return new this(); }
  static async open() { return new this(); }
  async indexAll() {}
  async sync() {}
  async getStats() {
    return { nodeCount: 3, edgeCount: 4, fileCount: 2,
      nodesByKind: { function: 3 }, edgesByKind: { calls: 4 },
      filesByLanguage: { typescript: 2 }, dbSizeBytes: 2048, walSizeBytes: 0, lastUpdated: 1 };
  }
  async getNodesByName(name) {
    return [{ id: 'n1', kind: 'function', name, qualifiedName: 'pkg.' + name,
      filePath: 'a.ts', startLine: 10, endLine: 12, startColumn: 0, endColumn: 1,
      signature: name + '(): void' }];
  }
  async getCallers() {
    return [{ node: { id: 'c1', kind: 'function', name: 'caller', filePath: 'b.ts', startLine: 5 },
      edge: { source: 'c1', target: 'n1', kind: 'calls' } }];
  }
  async getImpactRadius() {
    const nodes = new Map();
    nodes.set('n1', { id: 'n1', kind: 'function', name: 'x', filePath: 'a.ts', startLine: 10 });
    nodes.set('n2', { id: 'n2', kind: 'function', name: 'y', filePath: 'b.ts', startLine: 5 });
    return { nodes, edges: [{ source: 'n1', target: 'n2', kind: 'calls' }], roots: ['n1'] };
  }
  watch() { return true; }
  unwatch() { return true; }
  close() {}
} };
`

// fakeSDKBundle installs a bundle whose bundled node is a copy of the
// host Node, so the driver can be exercised without a real bundle.
func fakeSDKBundle(t *testing.T, tersioHome string) {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("host node not available for driver test")
	}
	platform, arch := platformTarget()
	dir := filepath.Join(tersioHome, "codegraph", "bundles", platform+"-"+arch+"-1.2.3")
	if err := os.MkdirAll(filepath.Join(dir, "lib", "dist"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "lib", "dist", "index.js"), []byte(fakeSDK), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "package.json"),
		[]byte(`{"name":"@colbymchenry/codegraph-`+platform+`-`+arch+`","version":"1.2.3"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	src, err := os.Open(node)
	if err != nil {
		t.Skip("cannot open host node")
	}
	defer src.Close()
	dst, err := os.OpenFile(filepath.Join(dir, nodeName()), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.Copy(dst, src); err != nil {
		dst.Close()
		t.Fatal(err)
	}
	if err := dst.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestDriverOpsAgainstFakeSDK(t *testing.T) {
	_, tersioHome := isolate(t)
	fakeSDKBundle(t, tersioHome)
	repo := t.TempDir()
	if err := os.Mkdir(filepath.Join(repo, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}

	// Nothing to sync before an index exists.
	if stats, err := Sync(repo); err != nil || stats != nil {
		t.Fatalf("Sync before index = (%v, %v), want (nil, nil)", stats, err)
	}
	stats, err := Index(repo)
	if err != nil {
		t.Fatalf("Index: %v", err)
	}
	if stats.NodeCount != 3 || stats.EdgeCount != 4 || stats.FileCount != 2 {
		t.Fatalf("Index stats = %+v", stats)
	}

	// Status reads the real db file size once an index exists.
	dbDir := filepath.Join(repo, ".codegraph")
	if err := os.MkdirAll(dbDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dbDir, "codegraph.db"), make([]byte, 1024), 0o644); err != nil {
		t.Fatal(err)
	}
	status := GetStatus(repo)
	if !status.Initialized || status.NodeCount != 3 || status.DBSizeBytes != 1024 {
		t.Fatalf("GetStatus = %+v, want initialized, 3 nodes, 1024-byte db", status)
	}
	if status.NodesByKind["function"] != 3 || status.FilesByLanguage["typescript"] != 2 {
		t.Fatalf("GetStatus breakdowns = %+v", status)
	}
	if stats, err := Sync(repo); err != nil || stats == nil || stats.NodeCount != 3 {
		t.Fatalf("Sync = (%v, %v)", stats, err)
	}

	result, err := Explore("doThing", repo)
	if err != nil {
		t.Fatalf("Explore: %v", err)
	}
	if len(result.Symbols) != 1 || len(result.Symbols[0].Callers) != 1 {
		t.Fatalf("Explore = %+v", result)
	}
	blast := result.Symbols[0].BlastRadius
	if blast.AffectedNodes != 2 || blast.AffectedFiles != 2 || blast.AffectedEdges != 1 {
		t.Fatalf("blast radius = %+v", blast)
	}

	t.Chdir(repo)
	var out, errOut bytes.Buffer
	if code := run([]string{"status"}, &out, &errOut); code != 0 {
		t.Fatalf("run(status) = %d, stderr %q", code, errOut.String())
	}
	for _, want := range []string{"Nodes: 3", "Edges: 4", "Files: 2", "DB Size: 1.0 KB", "Sync mode: live"} {
		if !strings.Contains(out.String(), want) {
			t.Fatalf("run(status) output missing %q:\n%s", want, out.String())
		}
	}
}
