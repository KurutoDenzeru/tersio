// trim-2 port checks: golden parity with upstream v5.1.0, refusal cases,
// and the pi/omp tool-result hook. A wrong cut is worse than no cut, so
// every failure path must keep the original text.
import { expect, test } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Cache and settings land in a throwaway home for this file.
process.env.TERSIO_HOME = mkdtempSync(path.join(tmpdir(), 'tersio-trim2-'));

import trim2Extension from '../../extensions/trim2/index.ts';
import { compress } from '../../extensions/shared/trim2/trim.ts';
import { cacheGet } from '../../extensions/shared/cache-store.ts';
import { sha256Hex } from '../../extensions/shared/utils.ts';
import type { ExtensionApi, ExtensionCtx, SessionEntry, ToolResultEvent } from '../../extensions/shared/types.ts';

const QUERY = 'Why did the checkout payment fail? Find the ledger error.';

/** The upstream golden fixture (engine/trim2 trim_test.go logContext). */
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

const GOLDEN = [
  '$ kubectl logs deploy/checkout --since=1h',
  '2026-10-11T03:00:00Z INFO checkout request 1000 served in 10ms',
  '2026-10-11T03:00:01Z INFO checkout request 1001 served in 11ms',
  '… 28 lines …',
  '2026-10-11T03:00:30Z INFO checkout request 1030 served in 23ms',
  '2026-10-11T03:00:31Z INFO checkout request 1031 served in 24ms',
  '… 236 lines …',
  '2026-10-11T03:04:28Z INFO checkout request 1268 served in 23ms',
  '2026-10-11T03:04:29Z INFO checkout request 1269 served in 24ms',
  '2026-10-11T03:04:30Z INFO checkout request 1270 served in 25ms',
  '2026-10-11T03:04:31Z INFO checkout request 1271 served in 26ms',
  '2026-10-11T03:04:31Z ERROR payment client: ledger-db timeout after 30s (order 1271)',
  '    at LedgerClient.charge (ledger/client.go:88)',
  '2026-10-11T03:04:32Z INFO checkout request 1272 served in 10ms',
  '2026-10-11T03:04:33Z INFO checkout request 1273 served in 11ms',
  '2026-10-11T03:04:34Z INFO checkout request 1274 served in 12ms',
  '2026-10-11T03:04:35Z INFO checkout request 1275 served in 13ms',
  '… 124 lines …',
  'exit status 1',
  '',
].join('\n');

test('balanced compress reproduces the upstream golden output byte for byte', () => {
  const res = compress(logContext(), QUERY);
  expect(res.unchanged).toBe(false);
  expect(res.keptLines).toBe(16);
  expect(res.output).toBe(GOLDEN);
});

test('every operating point keeps the error line', () => {
  for (const point of ['conservative', 'balanced', 'aggressive', 'max', 'smart_max']) {
    const res = compress(logContext(), QUERY, { point });
    expect(res.unchanged, point).toBe(false);
    expect(res.output, point).toContain('ledger-db timeout');
    expect(res.output, point).toContain('LedgerClient.charge');
  }
  expect(compress(logContext(), QUERY, { point: 'smart_max' }).keptLines).toBe(9);
});

test('refusals leave the context unchanged', () => {
  const ctx = logContext();
  expect(compress(ctx, '').reason).toBe('no query');
  expect(compress(ctx, 'continue').reason).toBe('exhaustive query');
  expect(compress(ctx, 'review the whole log').reason).toBe('exhaustive query');
  expect(compress(ctx, 'ok fix it').reason).toBe('vague query');
  expect(compress('tiny\n', QUERY).reason).toBe('context below the minimum size');
  expect(compress(ctx, QUERY, { point: 'bogus' }).reason).toBe('unknown operating point');
});

test('CRLF input keeps CRLF on every line', () => {
  const res = compress(logContext().replaceAll('\n', '\r\n'), QUERY);
  expect(res.unchanged).toBe(false);
  for (const line of res.output.split('\n')) {
    if (line !== '') expect(line.endsWith('\r')).toBe(true);
  }
});

type Handler = (event: never, ctx: ExtensionCtx) => Promise<unknown>;

function harness(entries: unknown[]) {
  const handlers = new Map<string, Handler>();
  let tool: { execute: Handler } | null = null;
  const api: Record<string, unknown> = {
    setLabel() {},
    registerTool(config: { execute: Handler }) {
      tool = config as { execute: Handler };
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

test('hook trims a large result with no mode entry and the original is retrievable', async () => {
  const ctxText = logContext();
  const h = harness([userEntry(QUERY)]);
  const out = (await h.fire({
    toolName: 'bash',
    content: [{ type: 'text', text: ctxText }],
  })) as { content: Array<{ type: string; text: string }> } | undefined;
  expect(out).toBeDefined();
  const text = out?.content[0].text ?? '';
  expect(text).toContain('ledger-db timeout');
  expect(text).toContain('[trim-2 elided');
  const hash = sha256Hex(ctxText);
  expect(text).toContain(hash);
  expect(cacheGet(`trim2.${hash}`)).toBe(ctxText);
  const retrieved = (await h.tool()?.execute('call-1' as never, { args: [hash] } as never, h.ctx)) as {
    isError: boolean;
    content: Array<{ text: string }>;
  };
  expect(retrieved.isError).toBe(false);
  expect(retrieved.content[0].text).toBe(ctxText);
});

test('hook stays inert on error results, small text, and non-text parts', async () => {
  const ctxText = logContext();
  const h = harness([userEntry(QUERY)]);
  expect(await h.fire({ toolName: 'bash', isError: true, content: [{ type: 'text', text: ctxText }] })).toBeUndefined();
  expect(await h.fire({ toolName: 'bash', content: [{ type: 'text', text: 'short\n'.repeat(20) }] })).toBeUndefined();
  expect(await h.fire({ toolName: 'bash', content: [{ type: 'image', text: ctxText }] })).toBeUndefined();
});

test('annotated markers carry verified summaries when opted in', () => {
  const res = compress(logContext(), QUERY, { point: 'smart_max', annotateOmitted: true });
  expect(res.unchanged).toBe(false);
  expect(res.output).toContain('verified: 0 errors/warnings');
});
