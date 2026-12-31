package codegraph

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// The SDK driver runs the bundle's bundled Node with a `-e` script that
// loads the CodeGraph class from the resolved library, performs one op,
// and answers with a single JSON document on stdout. Requests go on
// stdin, so no IPC channel or worker lifecycle is needed for one-shot
// CLI work; the session watcher (which owns watch/unwatch) is not
// ported here.

// requestTimeout is the SDK deadline: TERSIO_CODEGRAPH_TIMEOUT_MS when
// it parses to a positive number, otherwise 120s.
func requestTimeout() time.Duration {
	if raw := strings.TrimSpace(os.Getenv("TERSIO_CODEGRAPH_TIMEOUT_MS")); raw != "" {
		if ms, err := strconv.ParseFloat(raw, 64); err == nil && ms > 0 {
			return time.Duration(ms) * time.Millisecond
		}
	}
	return 120 * time.Second
}

func bundleRootFor(lib string) string {
	return filepath.Dir(filepath.Dir(filepath.Dir(lib)))
}

func nodeName() string {
	if runtime.GOOS == "windows" {
		return "node.exe"
	}
	return "node"
}

// bundledNode prefers the bundle's own Node runtime and falls back to a
// host Node, as the TS worker did.
func bundledNode(lib string) (string, error) {
	candidate := filepath.Join(bundleRootFor(lib), nodeName())
	if exists(candidate) {
		return candidate, nil
	}
	if path, err := exec.LookPath(nodeName()); err == nil {
		return path, nil
	}
	return "", errors.New("CodeGraph requires Node.js 22.5 or later.")
}

func envWithout(keys ...string) []string {
	drop := make(map[string]bool, len(keys))
	for _, k := range keys {
		drop[k] = true
	}
	env := make([]string, 0, len(os.Environ())+len(keys))
	for _, kv := range os.Environ() {
		if i := strings.IndexByte(kv, '='); i > 0 && drop[kv[:i]] {
			continue
		}
		env = append(env, kv)
	}
	return env
}

type driverRequest struct {
	Op    string `json:"op"`
	Root  string `json:"root"`
	Query string `json:"query,omitempty"`
}

type driverResponse struct {
	OK     bool            `json:"ok"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  string          `json:"error,omitempty"`
}

// driverScript is the Node program run with `-e`. It reads one JSON
// request from stdin and writes one JSON response to stdout.
const driverScript = `
const fs = require('node:fs');
const path = require('node:path');
const libPath = process.argv[1];
const mod = require(libPath);
const Graph = mod.CodeGraph || (mod.default && mod.default.CodeGraph);
if (!Graph) throw new Error('CodeGraph SDK is incompatible');
const dbPath = (root) => path.join(root, '.codegraph', 'codegraph.db');
const hasDb = (root) => { try { fs.statSync(dbPath(root)); return true; } catch { return false; } };
const dbSize = (root) => { try { return fs.statSync(dbPath(root)).size; } catch { return 0; } };
function impactValues(impact) {
  const nodes = impact && impact.nodes;
  if (nodes instanceof Map) return Array.from(nodes.values());
  if (Array.isArray(nodes)) return nodes;
  if (nodes && typeof nodes === 'object') return Object.values(nodes);
  return [];
}
function impactCount(impact) {
  const nodes = impact && impact.nodes;
  if (nodes instanceof Map) return nodes.size;
  if (Array.isArray(nodes)) return nodes.length;
  if (nodes && typeof nodes === 'object') return Object.keys(nodes).length;
  return 0;
}
async function openOrInit(root) {
  if (hasDb(root)) return await Graph.open(root);
  return await Graph.init(root);
}
async function run(request) {
  const root = request.root;
  switch (request.op) {
    case 'status': {
      if (!hasDb(root)) {
        return { initialized: false, nodeCount: 0, edgeCount: 0, fileCount: 0, dbSizeBytes: 0, isWatching: false, isIndexing: false };
      }
      const graph = await Graph.open(root);
      try {
        const stats = await graph.getStats();
        return { ...stats, initialized: true, dbSizeBytes: dbSize(root) || stats.dbSizeBytes || 0 };
      } finally { graph.close(); }
    }
    case 'index': {
      const graph = await openOrInit(root);
      try {
        await graph.indexAll();
        return await graph.getStats();
      } finally { graph.close(); }
    }
    case 'sync': {
      if (!hasDb(root)) return null;
      const graph = await Graph.open(root);
      try {
        await graph.sync();
        return await graph.getStats();
      } finally { graph.close(); }
    }
    case 'explore': {
      const fresh = !hasDb(root);
      const graph = await openOrInit(root);
      try {
        if (fresh) await graph.indexAll();
        let nodes = await graph.getNodesByName(request.query);
        if ((!nodes || nodes.length === 0) && typeof graph.searchNodes === 'function') {
          nodes = await graph.searchNodes(request.query);
        }
        const symbols = [];
        for (const node of (nodes || []).slice(0, 10)) {
          const callers = (await graph.getCallers(node.id)).slice(0, 25);
          const impact = await graph.getImpactRadius(node.id);
          const files = new Set();
          for (const hit of impactValues(impact)) if (hit && hit.filePath) files.add(hit.filePath);
          symbols.push({
            node,
            callers,
            blastRadius: {
              affectedNodes: impactCount(impact),
              affectedFiles: files.size,
              affectedEdges: (impact && impact.edges && impact.edges.length) || 0,
            },
          });
        }
        return { query: request.query, symbols };
      } finally { graph.close(); }
    }
    default:
      throw new Error('Unknown operation: ' + request.op);
  }
}
(async () => {
  let request;
  try { request = JSON.parse(fs.readFileSync(0, 'utf8')); }
  catch (error) { console.log(JSON.stringify({ ok: false, error: 'Invalid CodeGraph request: ' + error.message })); process.exitCode = 1; return; }
  try {
    const result = await run(request);
    console.log(JSON.stringify({ ok: true, result: result === undefined ? null : result }));
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: error && error.message ? error.message : String(error) }));
    process.exitCode = 1;
  }
})();
`

// runDriver executes one SDK op against root and returns the raw result
// payload, or an error carrying the SDK's own message when it fails.
func runDriver(op, root, query string) (json.RawMessage, error) {
	lib := ResolveLibrary()
	if lib == "" {
		return nil, errors.New("CodeGraph bundle is not installed. Run: tersio codegraph install")
	}
	node, err := bundledNode(lib)
	if err != nil {
		return nil, err
	}
	timeout := requestTimeout()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, node, "--liftoff-only", "-e", driverScript, lib)
	cmd.Env = append(envWithout("CODEGRAPH_LIB_PATH", "CODEGRAPH_TELEMETRY"),
		"CODEGRAPH_LIB_PATH="+lib, "CODEGRAPH_TELEMETRY=0")
	payload, err := json.Marshal(driverRequest{Op: op, Root: root, Query: query})
	if err != nil {
		return nil, err
	}
	cmd.Stdin = bytes.NewReader(payload)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, fmt.Errorf("CodeGraph did not answer within %dms.", timeout.Milliseconds())
		}
		var resp driverResponse
		if json.Unmarshal(bytes.TrimSpace(stdout.Bytes()), &resp) == nil && resp.Error != "" {
			return nil, errors.New(resp.Error)
		}
		if msg := strings.TrimSpace(stderr.String()); msg != "" {
			return nil, fmt.Errorf("%s", msg)
		}
		return nil, err
	}
	var resp driverResponse
	if err := json.Unmarshal(bytes.TrimSpace(stdout.Bytes()), &resp); err != nil {
		return nil, fmt.Errorf("invalid CodeGraph response: %w", err)
	}
	if !resp.OK {
		if resp.Error != "" {
			return nil, errors.New(resp.Error)
		}
		return nil, errors.New("invalid response from CodeGraph driver")
	}
	if len(resp.Result) == 0 {
		return nil, errors.New("invalid response from CodeGraph driver")
	}
	return resp.Result, nil
}

func driverStatus(root string) (CodeGraphStatus, error) {
	raw, err := runDriver("status", root, "")
	if err != nil {
		return CodeGraphStatus{}, err
	}
	var status CodeGraphStatus
	if err := json.Unmarshal(raw, &status); err != nil {
		return CodeGraphStatus{}, err
	}
	return status, nil
}

func driverIndex(root string) (Stats, error) {
	raw, err := runDriver("index", root, "")
	if err != nil {
		return Stats{}, err
	}
	var stats Stats
	if err := json.Unmarshal(raw, &stats); err != nil {
		return Stats{}, err
	}
	return stats, nil
}

func driverSync(root string) (*Stats, error) {
	if !exists(filepath.Join(root, ".codegraph", "codegraph.db")) {
		return nil, nil
	}
	raw, err := runDriver("sync", root, "")
	if err != nil {
		return nil, err
	}
	if string(raw) == "null" {
		return nil, nil
	}
	var stats Stats
	if err := json.Unmarshal(raw, &stats); err != nil {
		return nil, err
	}
	return &stats, nil
}

func driverExplore(query, root string) (ExploreResult, error) {
	raw, err := runDriver("explore", root, query)
	if err != nil {
		return ExploreResult{}, err
	}
	var result ExploreResult
	if err := json.Unmarshal(raw, &result); err != nil {
		return ExploreResult{}, err
	}
	if result.Symbols == nil {
		result.Symbols = []Symbol{}
	}
	return result, nil
}
