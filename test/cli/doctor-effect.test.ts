import { afterEach, expect, test } from 'vitest';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { duplicateRtkHook, tokenfoldEffect } from '../../cli/doctor.ts';

const SENTINEL = 'FATAL checkout failed order=8841';
const servers: Server[] = [];
const dirs: string[] = [];

afterEach(() => {
  seen.length = 0;
  for (const server of servers.splice(0)) server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** What each stub proxy was asked, so a probe that moved to another method or path cannot pass by accident. */
const seen: { method?: string; url?: string; body: string }[] = [];

/** A loopback stand-in for tokenfold's /v1/compress that answers with `reply`; any other request is a 404. */
async function proxy(status: number, reply: unknown): Promise<string> {
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body });
      const known = req.method === 'POST' && req.url === '/v1/compress';
      res.writeHead(known ? status : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(known ? reply : { error: 'not found' }));
    });
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

const answer = (before: number, after: number, text: string, transforms: string[] = ['router:log']) => ({
  tokens_before: before,
  tokens_after: after,
  messages: [{ role: 'user', content: text }],
  transforms_applied: transforms,
});

test('tokenfold-effect passes when tokens drop and the sentinel line survives', async () => {
  const url = await proxy(200, answer(1000, 300, `kept\n${SENTINEL}`));
  const result = await tokenfoldEffect(url);
  expect(result.kind).toBe('ok');
  expect(result).toMatchObject({ detail: expect.stringContaining('tokens 1000->300') });
  // The probe posts the log payload, with its FATAL line, to the compress route and nothing else.
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatchObject({ method: 'POST', url: '/v1/compress' });
  expect(JSON.parse(seen[0]!.body).messages[0].content).toContain(SENTINEL);
});

test('tokenfold-effect fails when tokens drop but no transform is reported', async () => {
  const url = await proxy(200, answer(1000, 300, `kept\n${SENTINEL}`, []));
  expect(await tokenfoldEffect(url)).toMatchObject({ kind: 'fail', detail: expect.stringContaining('no transform') });
});

test('tokenfold-effect fails when the proxy did not shrink the payload', async () => {
  const url = await proxy(200, answer(1000, 1000, SENTINEL));
  expect(await tokenfoldEffect(url)).toMatchObject({ kind: 'fail', detail: expect.stringContaining('no drop') });
});

test('tokenfold-effect fails when compression dropped the sentinel line', async () => {
  const url = await proxy(200, answer(1000, 300, 'summary only'));
  expect(await tokenfoldEffect(url)).toMatchObject({ kind: 'fail', detail: expect.stringContaining('sentinel') });
});

test('tokenfold-effect skips instead of failing when the proxy cannot be read', async () => {
  expect((await tokenfoldEffect(await proxy(403, { error: 'bridge' }))).kind).toBe('skip');
  expect((await tokenfoldEffect(await proxy(200, { unrelated: true }))).kind).toBe('skip');
  expect((await tokenfoldEffect('http://127.0.0.1:1/')).kind).toBe('skip');
});

test('tokenfold-effect never sends the payload beyond loopback', async () => {
  expect(await tokenfoldEffect('http://example.com/')).toMatchObject({ kind: 'skip', reason: expect.stringContaining('loopback') });
});

test('duplicate rtk hook is reported only when the legacy file exists and the Tersio hook is on', () => {
  const omp = mkdtempSync(path.join(os.tmpdir(), 'tersio-dup-'));
  dirs.push(omp);
  expect(duplicateRtkHook([omp], true)).toBeNull();
  mkdirSync(path.join(omp, 'extensions'));
  const legacy = path.join(omp, 'extensions', 'rtk.ts');
  writeFileSync(legacy, '// legacy', 'utf8');
  expect(duplicateRtkHook([omp], true)).toBe(legacy);
  expect(duplicateRtkHook([omp], false)).toBeNull();
  expect(duplicateRtkHook([null], true)).toBeNull();
});
