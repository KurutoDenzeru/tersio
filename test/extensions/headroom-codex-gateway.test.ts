import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import {
  chatGptAuthMarker,
  codexRouteDecision,
  linuxOwnershipCheck,
  macOwnershipCheck,
  startCodexGateway,
  windowsOwnershipCheck,
} from '../../extensions/shared/headroom-codex-gateway.ts';
import type { CodexGateway } from '../../extensions/shared/headroom-codex-gateway.ts';

const account = { authorization: 'Bearer token', 'chatgpt-account-id': 'acct_1' };
const jwt = `Bearer x.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct_2' } })).toString('base64url')}.y`;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

/** A stand-in for `headroom proxy`: /readyz, and every other path echoes method, URL, headers and body. */
function fakeHeadroom(dir: string, ignoreTerm = false): string {
  const script = path.join(dir, 'fake-headroom.mjs');
  const bin = path.join(dir, 'headroom');
  writeFileSync(
    script,
    `import http from 'node:http';
import net from 'node:net';
const args = process.argv.slice(2);
if (${ignoreTerm}) process.on('SIGTERM', () => {});
const udsAt = args.indexOf('--uds');
const uds = udsAt >= 0 ? args[udsAt + 1] : undefined;
const portAt = args.indexOf('--port');
const port = portAt >= 0 ? Number(args[portAt + 1]) : 0;
let requests = 0;
const server = http.createServer((req, res) => {
  if (req.url === '/readyz') { res.end('ok'); return; }
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    requests += 1;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body, requests }));
  });
});
server.on('upgrade', (req, socket) => {
  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n\\r\\n');
  socket.write('upgraded');
});
if (uds) server.listen(uds); else server.listen(port, '127.0.0.1');
`,
  );
  writeFileSync(bin, `#!/bin/sh\nexec node "${script}" "$@"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

async function gateway(bin: string, options: Parameters<typeof startCodexGateway>[0] extends infer T ? Omit<T, 'bin'> : never = {}) {
  const started = await startCodexGateway({ bin, readyTimeoutMs: 8_000, ...options });
  expect(started.ok, started.detail).toBe(true);
  const value = started.gateway as CodexGateway;
  cleanup.push(() => value.close());
  return value;
}


test('a missing Headroom binary is an explicit startup error', async () => {
  const started = await startCodexGateway({
    bin: path.join(tmpdir(), 'tersio-missing-headroom-binary'),
    readyTimeoutMs: 500,
  });
  expect(started.ok).toBe(false);
  expect(started.detail).toContain('did not start');
});

test('the route decision accepts Codex Responses and discovery only with a ChatGPT marker', () => {
  expect(codexRouteDecision('POST', '/v1/codex/responses', account)).toEqual({ ok: true, path: '/v1/codex/responses' });
  expect(codexRouteDecision('GET', '/v1/codex/models', account)).toEqual({ ok: true, path: '/v1/models' });
  expect(codexRouteDecision('POST', '/v1/codex/responses', { authorization: jwt })).toEqual({
    ok: true,
    path: '/v1/codex/responses',
  });
  expect(codexRouteDecision('POST', '/v1/chat/completions', account)).toMatchObject({ ok: false });
  expect(codexRouteDecision('POST', '/v1/codex/responses', { authorization: 'Bearer token' })).toMatchObject({ ok: false });
  expect(
    codexRouteDecision('POST', '/v1/codex/responses', { ...account, 'x-headroom-base-url': 'https://evil.example' }),
  ).toMatchObject({ ok: false });
  expect(codexRouteDecision('DELETE', '/v1/codex/responses', account)).toMatchObject({ ok: false });
});

test('an account header or an unverified JWT claim is the only accepted routing marker', () => {
  expect(chatGptAuthMarker(account)).toBe(true);
  expect(chatGptAuthMarker({ authorization: jwt })).toBe(true);
  expect(chatGptAuthMarker({ authorization: 'Bearer opaque' })).toBe(false);
  expect(chatGptAuthMarker({ authorization: 'Bearer x.not-json.y' })).toBe(false);
});

test('the transport forwards Codex traffic to its own Headroom child and rejects overrides', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tersio-gateway-test-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const gate = await gateway(fakeHeadroom(dir));
  const url = 'http://headroom.invalid/v1/codex/responses';
  const response = await gate.fetch(url, {
    method: 'POST',
    headers: { ...account, 'content-type': 'application/json', 'x-request-note': 'kept' },
    body: '{"input":"hello"}',
  });
  expect(response.status).toBe(200);
  const echoed = (await response.json()) as { url: string; headers: Record<string, string>; body: string };
  expect(echoed.url).toBe('/v1/codex/responses');
  expect(echoed.body).toBe('{"input":"hello"}');
  expect(echoed.headers['chatgpt-account-id']).toBe('acct_1');
  await expect(gate.fetch(url, {
    method: 'POST', headers: { ...account, 'x-headroom-base-url': 'https://evil.example' },
  })).rejects.toThrow('refusing the x-headroom-base-url');
  await expect(gate.fetch('http://headroom.invalid/v1/chat/completions', {
    method: 'POST', headers: account,
  })).rejects.toThrow('only Codex Responses');
  await expect(gate.fetch(url, { method: 'POST', headers: { authorization: 'Bearer opaque' } }))
    .rejects.toThrow('without a ChatGPT account marker');
  const jwtOnly = await gate.fetch(url, {
    method: 'POST', headers: { authorization: jwt, 'content-type': 'application/json' }, body: '{}',
  });
  expect(((await jwtOnly.json()) as { headers: Record<string, string> }).headers['chatgpt-account-id']).toBe('acct_2');
  const discovery = await gate.fetch('http://headroom.invalid/v1/codex/models', { headers: account });
  expect(((await discovery.json()) as { url: string }).url).toBe('/v1/models');
});

test('OpenRouter keeps Responses, Completions and the generation lookup on the private child', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tersio-gateway-openrouter-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const gate = await gateway(fakeHeadroom(dir));
  const upstream = 'https://openrouter.ai/api/v1';
  const headers = { authorization: 'Bearer synthetic-openrouter' };
  const send = async (path: string) =>
    (await gate.fetch(`${upstream}${path}`, { method: 'POST', headers, body: '{}' }, upstream, 'openrouter')).json();
  expect(await send('/responses')).toMatchObject({
    url: '/v1/responses',
    headers: {
      authorization: 'Bearer synthetic-openrouter',
      'x-headroom-base-url': 'https://openrouter.ai',
      'x-headroom-original-path': '/api/v1/responses',
    },
  });
  expect(await send('/chat/completions')).toMatchObject({
    url: '/v1/chat/completions',
    headers: { 'x-headroom-original-path': '/api/v1/chat/completions' },
  });
  const lookup: { method: string; url: string; headers: Record<string, string> } =
    await (await gate.fetch(`${upstream}/generation?id=gen-1`, { headers }, upstream, 'openrouter')).json();
  expect(lookup).toMatchObject({
    method: 'GET',
    url: '/api/v1/generation?id=gen-1',
    headers: { authorization: 'Bearer synthetic-openrouter', 'x-headroom-base-url': 'https://openrouter.ai' },
  });
  expect(lookup.headers['x-headroom-original-path']).toBeUndefined();
  for (const path of ['/generation?id=gen-1&extra=1', '/generation', '/models']) {
    await expect(gate.fetch(`${upstream}${path}`, { headers }, upstream, 'openrouter'))
      .rejects.toThrow('unsupported OpenRouter lookup path');
  }
  await expect(gate.fetch(`${upstream}/responses`, { method: 'GET', headers }, upstream, 'openrouter'))
    .rejects.toThrow('unsupported OpenRouter lookup path');
});

test('the session transport refuses websocket upgrades', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tersio-gateway-ws-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const gate = await gateway(fakeHeadroom(dir));
  await expect(gate.fetch('http://headroom.invalid/v1/codex/responses', {
    method: 'GET', headers: { ...account, upgrade: 'websocket' },
  })).rejects.toThrow('websocket upgrades are not supported');
});

test('a TCP gate refuses to forward until the connection is proven owned by the child', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tersio-gateway-tcp-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const bin = fakeHeadroom(dir);
  let trusted = true;
  const owned = await gateway(bin, { transport: 'tcp', ownershipCheck: async () => trusted ? 'owned' : 'unowned' });
  expect((await owned.fetch('http://headroom.invalid/v1/codex/responses', { method: 'POST', headers: account })).status).toBe(200);
  trusted = false;
  await expect(owned.fetch('http://headroom.invalid/v1/codex/responses', { method: 'POST', headers: account }))
    .rejects.toThrow('not the Headroom child');

  const unowned = await startCodexGateway({
    bin,
    transport: 'tcp',
    readyTimeoutMs: 8_000,
    ownershipCheck: async () => 'unowned',
  });
  expect(unowned.ok).toBe(false);
  expect(unowned.detail).toContain('not the Headroom child');

  const unknown = await startCodexGateway({
    bin,
    transport: 'tcp',
    readyTimeoutMs: 8_000,
    ownershipCheck: async () => 'unverifiable',
  });
  expect(unknown.ok).toBe(false);
  expect(unknown.detail).toContain('could not be verified');
});

test('a fixed TCP port starts the owned child and rejects a conflicting listener before spawn', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tersio-gateway-fixed-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  const marker = path.join(dir, 'spawned');
  const bin = path.join(dir, 'marker-headroom');
  writeFileSync(bin, `#!/bin/sh\ntouch "${marker}"\n`);
  chmodSync(bin, 0o755);
  const conflict = await startCodexGateway({ bin, port });
  expect(conflict.ok).toBe(false);
  expect(conflict.detail).toContain(`${port} is already in use`);
  expect(existsSync(marker)).toBe(false);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const gate = await gateway(fakeHeadroom(dir), {
    port,
    ...(process.platform === 'linux' ? {} : { ownershipCheck: async () => 'owned' as const }),
  });
  expect((await gate.fetch('http://headroom.invalid/v1/codex/responses', { method: 'POST', headers: account })).status).toBe(200);
});

test('Linux ownership rejects missing and ambiguous tuples', async () => {
  const info = { localAddress: '127.0.0.1', localPort: 8787, remoteAddress: '127.0.0.1', remotePort: 12345 };
  const row = '0: 0100007F:2253 0100007F:3039 01 00000000:00000000 00:00000000 00000000 1000 0 12345';
  expect(await linuxOwnershipCheck(info, process.pid, () => 'header\n')).toBe('unverifiable');
  expect(await linuxOwnershipCheck(info, process.pid, (file) => file === 'net/tcp' ? `header\n${row}\n${row}` : 'header\n')).toBe('unverifiable');
});

test('macOS ownership checks the complete tuple and fails closed on ambiguity', async () => {
  const info = { localAddress: '127.0.0.1', localPort: 8787, remoteAddress: '127.0.0.1', remotePort: 12345 };
  const record = 'p42\nn127.0.0.1:8787->127.0.0.1:12345\n';
  expect(await macOwnershipCheck(info, 42, () => record)).toBe('owned');
  expect(await macOwnershipCheck(info, 42, () => record + record)).toBe('unverifiable');
  expect(await macOwnershipCheck(info, 42, () => record, () => '1')).toBe('owned');
  expect(await macOwnershipCheck(info, 43, () => record, () => '43')).toBe('owned');
  expect(await macOwnershipCheck(info, 42, () => 'p42\nn127.0.0.1:8787->127.0.0.1:12346\n')).toBe('unverifiable');
  expect(await macOwnershipCheck(info, 43, () => record, () => '0')).toBe('unowned');
  expect(await macOwnershipCheck(info, 42, () => { throw new Error('missing lsof'); })).toBe('unverifiable');
});

test('closing the transport kills an unresponsive child before the OMP 2000 ms handler limit', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tersio-gateway-stop-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const gate = await gateway(fakeHeadroom(dir, true));
  const started = performance.now();
  await gate.close();
  expect(performance.now() - started).toBeLessThan(2_000);
  expect(() => process.kill(gate.childPid, 0)).toThrow();
}, 6_000);

test('the Windows four-tuple check fails closed on ambiguity, errors and a foreign owner', async () => {
  const info = { localAddress: '127.0.0.1', localPort: 5000, remoteAddress: '127.0.0.1', remotePort: 6000 };
  const run = (output: string) => vi.fn(async () => output);
  expect(await windowsOwnershipCheck(info, 42, run('OWNED'), 'win32')).toBe('owned');
  expect(await windowsOwnershipCheck(info, 42, run('UNOWNED'), 'win32')).toBe('unowned');
  expect(await windowsOwnershipCheck(info, 42, run('AMBIGUOUS'), 'win32')).toBe('unverifiable');
  expect(await windowsOwnershipCheck(info, 42, vi.fn(async () => { throw new Error('no powershell'); }), 'win32')).toBe(
    'unverifiable',
  );
  expect(await windowsOwnershipCheck(info, 42, run('OWNED'))).toBe('unverifiable');
  const runner = run('OWNED');
  expect(await windowsOwnershipCheck({ ...info, localAddress: "x'; rm -rf" }, 42, runner, 'win32')).toBe('unverifiable');
  expect(runner).not.toHaveBeenCalled();
});

test('a dead Headroom child makes the gate fail closed instead of falling back', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tersio-gateway-dead-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const gate = await gateway(fakeHeadroom(dir));
  process.kill(gate.childPid, 'SIGTERM');
  await vi.waitFor(() => {
    try {
      process.kill(gate.childPid, 0);
    } catch {
      return;
    }
    throw new Error('child still running');
  });
  await expect(gate.fetch('http://headroom.invalid/v1/codex/responses', { method: 'POST', headers: account }))
    .rejects.toThrow('Headroom child has exited');
});
