// Trim-2 sidecar hook checks: a stub caveman-mcp binary speaks the codemode
// JSON-RPC surface, and the hook must trim through it, cache the original,
// and recover by hash or upstream handle. Every failure path keeps the
// original output: a wrong trim is worse than no trim.
import {afterEach, beforeEach, expect, test, vi} from 'vitest';
import {execFileSync} from 'node:child_process';
import {chmodSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {readTrim2Stats} from '../../extensions/shared/usage-ledger.ts';
import trim2Extension, {trimToolResult} from '../../extensions/trim2/index.ts';
import {cacheGet, cachePut} from '../../extensions/shared/cache-store.ts';
import * as sqlite from '../../extensions/shared/sqlite.ts';
import {sha256Hex} from '../../extensions/shared/utils.ts';
import type {ExtensionApi, ExtensionCtx, SessionEntry, ToolResultEvent} from '../../extensions/shared/types.ts';

// Cache and settings land in a throwaway home for this file.
process.env.TERSIO_HOME = mkdtempSync(path.join(tmpdir(), 'tersio-trim2-'));

const QUERY = 'Why did the checkout payment fail? Find the ledger error.';
beforeEach(() => {
  vi.stubEnv('TERSIO_TRIM2', '1');
  writeFileSync(path.join(process.env.TERSIO_HOME!, 'settings.json'), '{}\n');
});
afterEach(() => vi.unstubAllEnvs());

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
    '        const code = req.params.arguments.code;',
    "        const recover = code.includes('OMP_EQUAL') ? 'trim2_retrieve --args t2_' + '0'.repeat(8) : 'trim2_retrieve using t2_' + '0'.repeat(8);",
    "        const marker = '\\n[trim-2 elided 0 lines (smart_max); recover with ' + recover + ']';",
    "        const text = code.includes('OMP_EQUAL') || code.includes('EQUAL' + 'x'.repeat(4091)) ? 'x'.repeat(4096 - Buffer.byteLength(marker)) : code.includes('é'.repeat(2048)) ? 'x'.repeat(4095 - Buffer.byteLength(marker)) : code.includes('x'.repeat(4096)) ? 'x'.repeat(4095) : 'stub trimmed ERROR line\\nstub second line';",
    "        const env = { result: text, tool_calls: 0, ccr_handles: { trim_1: 'stub-handle' } };",
    "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: JSON.stringify(env) }], isError: false } }) + '\\n');",
    "      } else if (req.params.name === 'caveman_retrieve') {",
    "        const found = req.params.arguments.recovery_handle === 'stub-handle';",
    "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: found ? 'upstream original text\\nlast line' : 'missing' }], isError: !found } }) + '\\n');",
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

function harness(entries: unknown[], omp = false) {
  const handlers = new Map<string, Handler>();
  let tool: { execute: ToolHandler } | null = null;
  const chain = {
    min() {
      return this;
    },
    describe() {
      return this;
    },
  };
  const api: Record<string, unknown> = {
    ...(omp ? { zod: { z: { object: (value: unknown) => value, array: () => chain, string: () => ({}) } } } : {}),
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
    hasHook: () => handlers.has('tool_result'),
    tool: () => tool,
  };
}

const userEntry = (text: string): unknown => ({
  type: 'message',
  message: { role: 'user', content: [{ type: 'text', text }] },
});

test('Trim-2 keeps retrieval available when disabled by default', () => {
  vi.stubEnv('TERSIO_TRIM2', undefined);
  const h = harness([userEntry(QUERY)]);
  expect(h.tool()).toBeDefined();
  expect(h.hasHook()).toBe(false);
});

test('host Trim-2 setting enables hook independently of environment override', () => {
  vi.stubEnv('TERSIO_TRIM2', '0');
  writeFileSync(
    path.join(process.env.TERSIO_HOME!, 'settings.json'),
    JSON.stringify({ hosts: { pi: { trim2Default: true }, pig: { trim2Default: false } } }),
  );
  expect(harness([userEntry(QUERY)]).hasHook()).toBe(true);
});

test('trimToolResult trims an OpenCode result and records opencode stats', async () => {
  stubBinary();
  const text = logContext();
  const before = readTrim2Stats();
  if (!before) throw new Error('Trim-2 metrics unavailable');
  const beforeCalls = before.opencode.calls;
  const beforeSaved = before.opencode.bytesSaved;
  const trimmed = await trimToolResult('opencode', text, QUERY, null, 'bash', []);
  expect(trimmed).toBeDefined();
  expect(trimmed).toContain('stub trimmed ERROR line');
  expect(trimmed).toContain('[trim-2 elided');
  const hash = sha256Hex(text);
  expect(trimmed).not.toContain(hash);
  expect(trimmed).not.toContain('stub-handle');
  const after = readTrim2Stats();
  if (!after) throw new Error('Trim-2 metrics unavailable');
  expect(after.opencode.calls - beforeCalls).toBe(1);
  expect(after.opencode.bytesSaved - beforeSaved).toBeGreaterThan(0);
  expect(await trimToolResult('opencode', 'short', QUERY, null, 'bash', [])).toBeNull();
});


test('hook trims through the sidecar, caches the original, and retrieves both ways', async () => {
  stubBinary();
  const before = readTrim2Stats();
  if (!before) throw new Error('Trim-2 metrics unavailable');
  const beforeCalls = before.pi.calls;
  const beforeSaved = before.pi.bytesSaved;
  const beforeRetrievals = before.pi.retrievals;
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
  const hash = sha256Hex(ctxText);
  expect(text).not.toContain('stub-handle');
  expect(text).not.toContain(hash);
  const id = `t2_${hash.slice(0, 8)}`;
  expect(text).toContain(`recover with trim2_retrieve using ${id}]`);
  expect(cacheGet(`trim2.${hash}`)).toBe(ctxText);
  expect(cacheGet(`trim2.id.${id}`)).toBe(hash);

  const byHash = (await h.tool()?.execute('call-1' as never, { args: [hash] } as never, h.ctx)) as {
    isError: boolean;
    content: Array<{ text: string }>;
  };
  expect(byHash.isError).toBe(false);
  const after = readTrim2Stats();
  if (!after) throw new Error('Trim-2 metrics unavailable');
  expect(after.pi.calls - beforeCalls).toBe(1);
  expect(after.pi.bytesSaved - beforeSaved).toBeGreaterThan(0);
  expect(after.pi.retrievals - beforeRetrievals).toBe(1);
  expect(byHash.content[0].text).toBe(ctxText);
  const byId = (await h.tool()?.execute('call-id' as never, { args: [id] } as never, h.ctx)) as {
    isError: boolean;
    content: Array<{ text: string }>;
  };
  expect(byId.isError).toBe(false);
  expect(byId.content[0].text).toBe(ctxText);
  vi.stubEnv('TERSIO_TRIM2', undefined);
  const disabled = harness([userEntry(QUERY)]);
  for (const key of [id, hash]) {
    const recovered = (await disabled.tool()!.execute('off' as never, { args: [key] } as never, disabled.ctx)) as {
      isError: boolean;
      content: Array<{ text: string }>;
    };
    expect(recovered.isError).toBe(false);
    expect(recovered.content[0].text).toBe(ctxText);
  }
  const byHandle = (await disabled.tool()?.execute('call-2' as never, { args: ['stub-handle'] } as never, disabled.ctx)) as {
    isError: boolean;
    content: Array<{ text: string }>;
  };
  expect(byHandle.isError).toBe(false);
  expect(byHandle.content[0].text).toBe('upstream original text\nlast line');
  vi.stubEnv('TERSIO_TRIM2', '1');
  const missingHandle = (await h
    .tool()!
    .execute('call-missing' as never, { args: ['missing-handle'] } as never, h.ctx)) as {
    isError: boolean;
  };
  expect(missingHandle.isError).toBe(true);

  const retrieve = async (args: string[]) =>
    (await h.tool()!.execute('call' as never, { args } as never, h.ctx)) as {
      isError: boolean;
      content: Array<{ text: string }>;
    };
  expect((await retrieve([hash, '2', '3'])).content[0].text).toBe(ctxText.split('\n').slice(1, 3).join('\n'));
  expect((await retrieve([id, '2', '3'])).content[0].text).toBe(ctxText.split('\n').slice(1, 3).join('\n'));
  expect((await retrieve(['stub-handle', '2', '2'])).content[0].text).toBe('last line');
  const lines = ctxText.split('\n');
  expect((await retrieve([hash, String(lines.length), String(lines.length)])).content[0].text).toBe(lines.at(-1));
  for (const args of [
    [],
    [hash, '1'],
    [hash, '0', '1'],
    [hash, '2', '1'],
    [hash, '1.5', '2'],
    [hash, '1', '999999'],
    [hash, '1', '2', '3'],
  ]) {
    const result = await retrieve(args);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/Invalid/);
  }
});

test('OMP marker gives an executable recovery command and keeps the full-marker byte threshold', async () => {
  stubBinary();
  const h = harness([userEntry(QUERY)], true);
  const text = logContext();
  const result = (await h.fire({ toolName: 'bash', content: [{ type: 'text', text }] })) as {
    content: Array<{ text: string }>;
  };
  const hash = sha256Hex(text);
  const id = `t2_${hash.slice(0, 8)}`;
  expect(result.content[0].text).toContain(`recover with trim2_retrieve --args ${id}]`);
  expect(result.content[0].text).not.toContain(hash);
  expect(result.content[0].text).not.toContain('stub-handle');
  const recovered = (await h.tool()!.execute('call' as never, { args: [id] } as never, h.ctx)) as {
    content: Array<{ text: string }>;
  };
  expect(recovered.content[0].text).toBe(text);
  expect(
    await h.fire({ toolName: 'bash', content: [{ type: 'text', text: 'OMP_EQUAL' + 'x'.repeat(4087) }] }),
  ).toBeUndefined();
});

test('OMP trimmed results retain host artifact references for both truncation limits', async () => {
  stubBinary();
  const h = harness([userEntry(QUERY)], true);
  const text = logContext() + '\n[original artifact: local://17.log]';
  const event = {
    toolName: 'bash',
    content: [{ type: 'text', text }],
    details: {
      meta: {
        truncation: { artifactId: '17' },
        limits: { columnTruncated: { artifactId: '18' } },
        minimized: { artifactId: '19' },
      },
      spotlight: { original: { url: 'local://20.log' } },
    },
  } as ToolResultEvent;
  const result = (await h.fire(event)) as { content: Array<{ text: string }> };
  expect(result.content[0].text).toContain('[OMP output artifact (may be capped): local://17.log]');
  expect(result.content[0].text).toContain('[OMP output artifact (may be capped): local://18.log]');
  expect(result.content[0].text).toContain('[OMP output artifact (may be capped): local://19.log]');
  expect(result.content[0].text).toContain('[OMP output artifact (may be capped): local://20.log]');
  const id = `t2_${sha256Hex(text).slice(0, 8)}`;
  const recovered = (await h.tool()!.execute('call' as never, { args: [id] } as never, h.ctx)) as {
    content: Array<{ text: string }>;
  };
  expect(recovered.content[0].text).toBe(text);

  const same = (await h.fire({
    ...event,
    details: { meta: { truncation: { artifactId: '17' }, limits: { columnTruncated: { artifactId: '17' } } } },
  } as ToolResultEvent)) as { content: Array<{ text: string }> };
  expect(same.content[0].text.match(/local:\/\/17\.log/g)).toHaveLength(1);
  const invalid = (await h.fire({
    ...event,
    details: {
      meta: { truncation: { artifactId: '../private' }, limits: { columnTruncated: { artifactId: 18 } } },
      spotlight: { original: { url: 'local://../private.log' } },
    },
  } as ToolResultEvent)) as { content: Array<{ text: string }> };
  expect(invalid.content[0].text).not.toContain('OMP output artifact');
});

test('OMP artifact marker cannot make trimmed output larger than the original', async () => {
  stubBinary();
  const h = harness([userEntry(QUERY)], true);
  const text = 'é'.repeat(2060);
  const event = { toolName: 'bash', content: [{ type: 'text', text }] };
  expect(await h.fire(event)).toBeDefined();
  expect(
    await h.fire({
      ...event,
      details: { meta: { truncation: { artifactId: '17' } } },
    } as ToolResultEvent),
  ).toBeUndefined();
});

test('short IDs survive another process and collisions never replace an existing ID', async () => {
  stubBinary();
  const h = harness([userEntry(QUERY)], true);
  const text = `${logContext()}\ncollision test`;
  const hash = sha256Hex(text);
  const prefix = `t2_${hash.slice(0, 8)}`;
  const priorHash = `${hash.slice(0, 8)}${'0'.repeat(56)}`;
  expect(cachePut(`trim2.id.${prefix}`, priorHash)).toBe(true);
  const trimmed = (await h.fire({ toolName: 'bash', content: [{ type: 'text', text }] })) as {
    content: Array<{ text: string }>;
  };
  const id = `t2_${hash.slice(0, 10)}`;
  expect(trimmed.content[0].text).toContain(`recover with trim2_retrieve --args ${id}]`);
  expect(cacheGet(`trim2.id.${prefix}`)).toBe(priorHash);
  const script = `
    import extension from ${JSON.stringify(path.resolve('extensions/trim2/index.ts'))};
    delete process.env.TERSIO_TRIM2;
    let tool;
    extension({ setLabel() {}, on() { throw new Error('unexpected hook'); }, registerTool(config) { tool = config; } });
    const result = await tool.execute('restart', { args: [${JSON.stringify(id)}] });
    const byHash = await tool.execute('restart', { args: [${JSON.stringify(hash)}] });
    const upstream = await tool.execute('restart', { args: ['stub-handle'] });
    process.stdout.write(JSON.stringify({ result, byHash, upstream }), () => process.exit(0));
  `;
  const { result, byHash, upstream } = JSON.parse(execFileSync('bun', ['-e', script], { encoding: 'utf8' })) as {
    result: { isError: boolean; content: Array<{ text: string }> };
    byHash: { isError: boolean; content: Array<{ text: string }> };
    upstream: { isError: boolean; content: Array<{ text: string }> };
  };
  expect(result.isError).toBe(false);
  expect(result.content[0].text).toBe(text);
  expect(byHash.isError).toBe(false);
  expect(byHash.content[0].text).toBe(text);
  expect(upstream.isError).toBe(false);
  expect(upstream.content[0].text).toBe('upstream original text\nlast line');
});

test('short IDs never fall back to upstream or return corrupted cache data', async () => {
  stubBinary();
  const h = harness([userEntry(QUERY)]);
  const text = `${logContext()}\nintegrity test`;
  const hash = sha256Hex(text);
  const id = `t2_${hash.slice(0, 8)}`;
  await h.fire({ toolName: 'bash', content: [{ type: 'text', text }] });
  const retrieve = async (key: string) =>
    (await h.tool()!.execute('call' as never, { args: [key] } as never, h.ctx)) as {
      isError: boolean;
      content: Array<{ text: string }>;
    };
  for (const key of ['t2_missing', 't2_ffffffff']) {
    expect((await retrieve(key)).isError).toBe(true);
  }
  expect(cachePut(`trim2.${hash}`, 'corrupted')).toBe(true);
  expect((await retrieve(id)).isError).toBe(true);
});

test('full hashes verify cached originals while CCR handles still recover upstream', async () => {
  stubBinary();
  const h = harness([userEntry(QUERY)]);
  const text = `${logContext()}\nfull hash integrity`;
  const hash = sha256Hex(text);
  const id = `t2_${hash.slice(0, 8)}`;
  await h.fire({ toolName: 'bash', content: [{ type: 'text', text }] });
  const retrieve = async (key: string) =>
    (await h.tool()!.execute('call' as never, { args: [key] } as never, h.ctx)) as {
      isError: boolean;
      content: Array<{ text: string }>;
    };
  expect(await retrieve(hash)).toMatchObject({ isError: false, content: [{ text }] });
  expect(await retrieve(id)).toMatchObject({ isError: false, content: [{ text }] });
  expect(cachePut(`trim2.${hash}`, 'corrupted')).toBe(true);
  const corrupted = await retrieve(hash);
  expect(corrupted.isError).toBe(true);
  expect(corrupted.content[0].text).not.toContain('corrupted');
  expect(cachePut(`trim2.${hash}`, '')).toBe(true);
  expect((await retrieve(hash)).isError).toBe(true);
  expect(await retrieve('stub-handle')).toMatchObject({
    isError: false,
    content: [{ text: 'upstream original text\nlast line' }],
  });
});

test('failed short ID reservation keeps the original untrimmed', async () => {
  stubBinary();
  const h = harness([userEntry(QUERY)]);
  const originalExec = sqlite.sqliteExec;
  const exec = vi.spyOn(sqlite, 'sqliteExec').mockImplementation((db, sql) => {
    if (sql.includes('INSERT OR IGNORE INTO cache')) throw new Error('injected reservation failure');
    return originalExec(db, sql);
  });
  try {
    expect(
      await h.fire({ toolName: 'bash', content: [{ type: 'text', text: `${logContext()}\nreservation failure` }] }),
    ).toBeUndefined();
  } finally {
    exec.mockRestore();
  }
});

test('failed cache write returns the untrimmed original after empty successful read', async () => {
  stubBinary();
  const h = harness([userEntry(QUERY)], true);
  const text = logContext();
  const originalExec = sqlite.sqliteExec;
  const exec = vi.spyOn(sqlite, 'sqliteExec').mockImplementation((db, sql) => {
    if (sql.includes('INSERT OR REPLACE INTO cache')) throw new Error('injected cache write failure');
    return originalExec(db, sql);
  });
  const originalRead = sqlite.sqliteRead;
  const read = vi
    .spyOn(sqlite, 'sqliteRead')
    .mockImplementation((db, sql) => (sql.startsWith('SELECT value FROM cache') ? '' : originalRead(db, sql)));
  try {
    const result = (await h.fire({ toolName: 'bash', content: [{ type: 'text', text }] })) as {
      content: Array<{ text: string }>;
    };
    const hash = sha256Hex(text);
    expect(result).toBeUndefined();
    expect(cacheGet(`trim2.${hash}`)).toBeNull();
  } finally {
    exec.mockRestore();
    read.mockRestore();
  }
});

test('hook keeps the original when the marker cancels the saving', async () => {
  stubBinary();
  const h = harness([userEntry(QUERY)]);
  const text = 'x'.repeat(4096);
  expect(await h.fire({ toolName: 'bash', content: [{ type: 'text', text }] })).toBeUndefined();
  expect(cacheGet(`trim2.${sha256Hex(text)}`)).toBeNull();
});

test('hook keeps the original when result and marker have exactly equal UTF-8 bytes', async () => {
  stubBinary();
  const h = harness([userEntry(QUERY)]);
  const text = 'EQUAL' + 'x'.repeat(4091);
  expect(await h.fire({ toolName: 'bash', content: [{ type: 'text', text }] })).toBeUndefined();
  expect(cacheGet(`trim2.${sha256Hex(text)}`)).toBeNull();
});

test('hook compares UTF-8 bytes for multibyte originals', async () => {
  stubBinary();
  const h = harness([userEntry(QUERY)]);
  const text = 'é'.repeat(2048);
  const out = (await h.fire({ toolName: 'bash', content: [{ type: 'text', text }] })) as {
    content: Array<{ text: string }>;
  };
  expect(Buffer.byteLength(out.content[0].text)).toBe(Buffer.byteLength(text) - 1);
  expect(cacheGet(`trim2.${sha256Hex(text)}`)).toBe(text);
});

test('hook does not trim an explicitly recovered original', async () => {
  stubBinary();
  const h = harness([userEntry(QUERY)]);
  const text = logContext();
  expect(await h.fire({ toolName: 'trim2_retrieve', content: [{ type: 'text', text }] })).toBeUndefined();
});

test('OMP bash retrieval preserves the original without bypassing other commands', async () => {
  stubBinary();
  const h = harness([userEntry(QUERY)]);
  const text = logContext();
  const trimmed = (await h.fire({
    toolName: 'bash',
    input: { command: 'cat log.txt' },
    content: [{ type: 'text', text }],
  })) as {
    content: Array<{ text: string }>;
  };
  expect(trimmed.content[0].text).toContain('[trim-2 elided');
  const hash = sha256Hex(text);
  const recovered = (await h.tool()!.execute('call' as never, { args: [hash] } as never, h.ctx)) as {
    content: Array<{ type: string; text: string }>;
  };
  expect(recovered.content[0].text).toBe(text);
  for (const [command, output] of [
    [`trim2_retrieve --args ${hash}`, text],
    [`trim2_retrieve -j '{"args":["${hash}"]}'`, text],
    [`trim2_retrieve --help && trim2_retrieve --args ${hash}`, `help\n${text}`],
    [`trim2_retrieve --args ${hash} | cat`, text],
    [`echo "$(trim2_retrieve --args ${hash})"`, text],
    [`trim2_retrieve --args ${hash}; cat log.txt`, `${text}\nother output`],
    ['echo trim2_retrieve', text],
    ['cat trim2_retrieve.log', text],
  ]) {
    const content = [{ type: 'text', text: output }];
    const result = (await h.fire({ toolName: 'bash', input: { command }, content })) as
      | { content: Array<{ text: string }> }
      | undefined;
    expect((result?.content ?? content)[0].text).toBe(output);
  }
  const retrieval = { tool: 'trim2_retrieve', mode: 'execute', exitCode: 0 };
  for (const command of ['$name --args key', 'echo "$(t${suffix} --args key)"', 'run | cat']) {
    expect(
      await h.fire({
        toolName: 'bash',
        input: { command },
        content: [{ type: 'text', text }],
        details: { toolCommands: [retrieval] },
      } as ToolResultEvent),
    ).toBeUndefined();
  }
  for (const [command, toolCommands] of [
    ['echo trim2_retrieve', []],
    ['cat log.txt', [{ tool: 'read', mode: 'execute' }]],
    ['trim2_retrieve --help', [{ tool: 'trim2_retrieve', mode: 'help' }]],
  ] as const) {
    const result = (await h.fire({
      toolName: 'bash',
      input: { command },
      content: [{ type: 'text', text }],
      details: { toolCommands },
    } as ToolResultEvent)) as { content: Array<{ text: string }> };
    expect(result.content[0].text).toContain('[trim-2 elided');
  }
  for (const toolCommands of [null, 'invalid', [null], [{ tool: 'trim2_retrieve' }]]) {
    expect(
      await h.fire({
        toolName: 'bash',
        input: { command: 'trim2_retrieve --args key' },
        content: [{ type: 'text', text }],
        details: { toolCommands },
      } as ToolResultEvent),
    ).toBeUndefined();
  }
  for (const command of ['cat log.txt', 'echo unrelated | cat']) {
    const result = (await h.fire({ toolName: 'bash', input: { command }, content: [{ type: 'text', text }] })) as {
      content: Array<{ text: string }>;
    };
    expect(result.content[0].text).toContain('[trim-2 elided');
  }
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
