// Trim-2 sidecar hook checks: a stub caveman-mcp binary speaks the codemode
// JSON-RPC surface, and the hook must trim through it, cache the original,
// and recover by hash or upstream handle. Every failure path keeps the
// original output: a wrong trim is worse than no trim.
import { expect, test } from 'vitest';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Cache and settings land in a throwaway home for this file.
process.env.TERSIO_HOME = mkdtempSync(path.join(tmpdir(), 'tersio-trim2-'));

import trim2Extension from '../../extensions/trim2/index.ts';
import { cacheGet } from '../../extensions/shared/cache-store.ts';
import { sha256Hex } from '../../extensions/shared/utils.ts';
import type { ExtensionApi, ExtensionCtx, SessionEntry, ToolResultEvent } from '../../extensions/shared/types.ts';

const QUERY = 'Why did the checkout payment fail? Find the ledger error.';

function logContext(): string {
  let b = '$ kubectl logs deploy/checkout --since=1h\n';
  for (let i = 0; i < 400; i++) {
    b += `2026-10-11T03:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z INFO checkout request ${1000 + i} served in ${10 + (i % 17)}ms\n`;
    if (i === 271) {
      b += '2026-10-11T03:04:31Z ERROR payment client: ledger-db timeout after 30s (order 1271)\n';
      b += '    at LedgerClient.charge (ledger/client.go:88)\n';
    }
  }
  return b + 'exit status 1\n';
}

/** A minimal codemode stub: initialize, codemode_execute trim, caveman_retrieve. */
function stubBinary(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'tersio-trim2-stub-'));
  const file = path.join(dir, 'caveman-mcp');
  const script = [
    '#!/usr/bin/env node',
    "let buf = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => {",
    '  buf += chunk;',
    '  let nl;',
    "  while ((nl = buf.indexOf('\\n')) >= 0) {",
    '    const line = buf.slice(0, nl).trim();',
    '    buf = buf.slice(nl + 1);',
    '    if (!line) continue;',
    '    const req = JSON.parse(line);',
    "    if (req.method === 'initialize') {",
    "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {} }) + '\\n');",
    "    } else if (req.method === 'tools/call') {",
    "      if (req.params.name === 'codemode_execute') {",
    "        const env = { result: 'stub trimmed ERROR line\\nstub second line', tool_calls: 0, ccr_handles: { trim_1: 'stub-handle' } };",
    "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: JSON.stringify(env) }], isError: false } }) + '\\n');",
    "      } else if (req.params.name === 'caveman_retrieve') {",
    "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'upstream original text' }], isError: false } }) + '\\n');",
    '      }',
    '    }',
    '  }',
    '});',
    '',
  ].join('\n');
  if (process.platform === 'win32') {
    // Windows cannot spawn an extensionless script; a .cmd shim forwards to node.
    const jsFile = path.join(dir, 'stub.mjs');
    const cmdFile = path.join(dir, 'caveman-mcp.cmd');
    writeFileSync(jsFile, script.replace('#!/usr/bin/env node\n', ''), 'utf8');
    writeFileSync(cmdFile, `@echo off\r\nnode "%~dp0stub.mjs" %*\r\n`, 'utf8');
    process.env.TERSIO_CAVEMAN_MCP = cmdFile;
    return cmdFile;
  }
  writeFileSync(file, script, 'utf8');
  chmodSync(file, 0o755);
  process.env.TERSIO_CAVEMAN_MCP = file;
  return file;
}

type Handler = (event: never, ctx: ExtensionCtx) => Promise<unknown>;
type ToolHandler = (id: string, params: never, ctx: ExtensionCtx) => Promise<unknown>;

function harness(entries: unknown[]) {
  const handlers = new Map<string, Handler>();
  let tool: { execute: ToolHandler } | null = null;
  const api: Record<string, unknown> = {
    setLabel() {},
    registerTool(config: { execute: ToolHandler }) {
      tool = config as { execute: ToolHandler };
    },
    on(event: string, handler: Handler) {
      handlers.set(event, handler);
    },
    cwd: '/tmp',
  };
  trim2Extension(api as unknown as ExtensionApi);
  const ctx = {
    hasUI: false,
    sessionManager: { getBranch: () => entries as SessionEntry[] },
  } as ExtensionCtx;
  return {
    ctx,
    fire: (event: ToolResultEvent) => handlers.get('tool_result')!(event as never, ctx),
    tool: () => tool,
  };
}

const userEntry = (text: string): unknown => ({
  type: 'message',
  message: { role: 'user', content: [{ type: 'text', text }] },
});

test('hook trims through the sidecar, caches the original, and retrieves both ways', async () => {
  stubBinary();
  const ctxText = logContext();
  const h = harness([userEntry(QUERY)]);
  const out = (await h.fire({
    toolName: 'bash',
    content: [{ type: 'text', text: ctxText }],
  })) as { content: Array<{ type: string; text: string }> } | undefined;
  expect(out).toBeDefined();
  const text = out?.content[0].text ?? '';
  expect(text).toContain('stub trimmed ERROR line');
  expect(text).toContain('[trim-2 elided');
  expect(text).toContain('upstream stub-handle');
  const hash = sha256Hex(ctxText);
  expect(text).toContain(hash);
  expect(cacheGet(`trim2.${hash}`)).toBe(ctxText);

  const byHash = (await h.tool()?.execute('call-1' as never, { args: [hash] } as never, h.ctx)) as {
    isError: boolean;
    content: Array<{ text: string }>;
  };
  expect(byHash.isError).toBe(false);
  expect(byHash.content[0].text).toBe(ctxText);

  const byHandle = (await h.tool()?.execute('call-2' as never, { args: ['stub-handle'] } as never, h.ctx)) as {
    isError: boolean;
    content: Array<{ text: string }>;
  };
  expect(byHandle.isError).toBe(false);
  expect(byHandle.content[0].text).toBe('upstream original text');
});

test('hook stays inert on error results, small text, non-text parts, and missing query', async () => {
  stubBinary();
  const ctxText = logContext();
  const h = harness([userEntry(QUERY)]);
  expect(await h.fire({ toolName: 'bash', isError: true, content: [{ type: 'text', text: ctxText }] })).toBeUndefined();
  expect(await h.fire({ toolName: 'bash', content: [{ type: 'text', text: 'short\n'.repeat(20) }] })).toBeUndefined();
  expect(await h.fire({ toolName: 'bash', content: [{ type: 'image', text: ctxText }] })).toBeUndefined();
  const noQuery = harness([]);
  expect(await noQuery.fire({ toolName: 'bash', content: [{ type: 'text', text: ctxText }] })).toBeUndefined();
});
