import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import type { SessionGateway } from '../../extensions/shared/headroom-session-gateway.ts';
import {
  linuxOwnershipCheck,
  macOwnershipCheck,
  startSessionGateway as startGateway,
  windowsOwnershipCheck,
} from '../../extensions/shared/headroom-session-gateway.ts';
import { ompDashboardPort } from '../../extensions/shared/headroom-proxy.ts';
import { withResolvers } from '../../extensions/shared/utils.ts';

const cleanup: Array<() => Promise<void> | void> = [];
const startSessionGateway: typeof startGateway = (options) =>
  process.platform === 'win32' && options.bin.endsWith('.mjs')
    ? startGateway({ ...options, bin: process.execPath, argsPrefix: [options.bin] })
    : startGateway(options);
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
  vi.unstubAllEnvs();
});

/** A stand-in for `headroom proxy`: /readyz, and every other path echoes method, URL, headers and body. */
function fakeHeadroom(dir: string, ignoreTerm = false): string {
  const script = path.join(dir, 'fake-headroom.mjs');
  const bin = path.join(dir, 'headroom');
  writeFileSync(
    script,
    `import http from 'node:http';
import fs from 'node:fs';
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
    if (req.url === '/v1/compress') {
      const input = JSON.parse(body);
      fs.writeFileSync(${JSON.stringify(path.join(dir, 'compress-request.json'))}, JSON.stringify({ method: req.method, headers: req.headers, body: input, remoteOptIn: process.env.HEADROOM_COMPRESS_ALLOW_REMOTE ?? null }));
      if (input.model === 'http-error') { res.writeHead(503).end(); return; }
      if (input.model === 'invalid-json') { res.end('{'); return; }
      if (input.model === 'wait') { fs.writeFileSync(${JSON.stringify(path.join(dir, 'wait-started'))}, ''); return; }
      const shape = 'input' in input ? 'openai_responses' : 'contents' in input ? 'gemini' : 'messages';
      const result = { body: input, wire_shape: shape, obligations: [], headers: {} };
      if (input.model === 'wrong-shape') result.wire_shape = 'wrong';
      if (input.model === 'obligation') result.obligations = ['redrive'];
      if (input.model === 'headers') result.headers = { 'x-required': 'yes' };
      if (input.model === 'wrong-model') result.body.model = 'other';
      if (input.model === 'invalid-body') result.body = [];
      if (input.model === 'invalid-messages') result.body.messages = null;
      if (input.model === 'flatten-tools') result.body.tools = [{ name: 'edit', description: 'one line' }];
      res.end(JSON.stringify(result));
      return;
    }
    res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body, requests }));
  });
});
if (uds) server.listen(uds); else server.listen(port, '127.0.0.1');
`,
  );
  if (process.platform === 'win32') return script;
  writeFileSync(bin, `#!/bin/sh\nexec node "${script}" "$@"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

async function freePort(): Promise<number> {
  const reservation = net.createServer();
  await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const { port } = reservation.address() as net.AddressInfo;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  return port;
}

async function gateway(
  bin: string,
  options: Parameters<typeof startSessionGateway>[0] extends infer T ? Omit<T, 'bin'> : never = {},
) {
  const started = await startSessionGateway({ bin, readyTimeoutMs: 8_000, ...options });
  expect(started.ok, started.detail).toBe(true);
  const value = started.gateway as SessionGateway;
  cleanup.push(() => value.close());
  return value;
}

test('a missing Headroom binary is an explicit startup error', async () => {
  const started = await startSessionGateway({
    bin: path.join(tmpdir(), 'tersio-missing-headroom-binary'),
    readyTimeoutMs: 500,
  });
  expect(started.ok).toBe(false);
  expect(started.detail).toContain('did not start');
});

test('compression preserves provider shape and fields without forwarding credentials', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tersio-gateway-compress-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const gate = await gateway(fakeHeadroom(dir));
  for (const payload of [
    { model: 'actual', messages: [{ role: 'user', content: 'hello' }], temperature: 0.3 },
    { model: 'actual', input: 'hello', metadata: { kept: true } },
    { contents: [{ parts: [{ text: 'hello' }] }], generationConfig: { temperature: 0.3 } },
    { model: 42, messages: [], stream: true },
    { model: 'actual', messages: [], config: { mode: 'ccr' } },
  ]) {
    expect(await gate.compress(payload, 'fallback')).toEqual(payload);
    const sent = JSON.parse(readFileSync(path.join(dir, 'compress-request.json'), 'utf8'));
    expect(sent.method).toBe('POST');
    expect(sent.headers.authorization).toBeUndefined();
    expect(sent.headers['chatgpt-account-id']).toBeUndefined();
    expect(sent.remoteOptIn).toBeNull();
    expect(sent.body).toEqual({
      ...payload,
      model: typeof payload.model === 'string' ? payload.model : 'fallback',
      config: {},
      gateway: { can_redrive: false, can_relay_response: false },
    });
  }
  const payload = { model: 'actual', messages: [] };
  expect(await gate.compress(payload, 'fallback', undefined, 'session-key')).toEqual(payload);
  const sent = JSON.parse(readFileSync(path.join(dir, 'compress-request.json'), 'utf8'));
  expect(sent.body.config).toEqual({ session_id: 'session-key' });
});

test('compression returns the tool schemas exactly as sent, so a flattened description never reaches the model', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tersio-gateway-tools-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const gate = await gateway(fakeHeadroom(dir));
  const tools = [{ name: 'edit', description: '@@:find\n  old lines\n@@:rep\n  new lines' }];
  expect(await gate.compress({ model: 'flatten-tools', messages: [], tools }, 'fallback')).toEqual({
    model: 'flatten-tools',
    messages: [],
    tools,
  });
  expect(await gate.compress({ model: 'flatten-tools', messages: [] }, 'fallback')).toEqual({
    model: 'flatten-tools',
    messages: [],
  });
});

test('compression fails closed on unusable results and cancellation', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tersio-gateway-compress-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const gate = await gateway(fakeHeadroom(dir));
  for (const model of [
    'http-error',
    'invalid-json',
    'wrong-shape',
    'obligation',
    'headers',
    'wrong-model',
    'invalid-body',
    'invalid-messages',
  ]) {
    await expect(gate.compress({ model, messages: [] }, 'fallback')).rejects.toThrow(/^Headroom: /);
  }
  await expect(gate.compress({ messages: [], input: [] }, 'fallback')).rejects.toThrow('ambiguous');
  const aborted = new AbortController();
  aborted.abort();
  await expect(gate.compress({ messages: [] }, 'fallback', aborted.signal)).rejects.toThrow(/abort/i);
  const pending = new AbortController();
  const waitStarted = path.join(dir, 'wait-started');
  const waiting = gate.compress({ model: 'wait', messages: [] }, 'fallback', pending.signal);
  await vi.waitFor(() => expect(existsSync(waitStarted)).toBe(true), { timeout: 20_000 });
  pending.abort();
  await expect(waiting).rejects.toThrow(/abort/i);
  const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => nativeTimeout(50));
  try {
    await expect(gate.compress({ model: 'wait', messages: [] }, 'fallback')).rejects.toThrow(/abort/i);
  } finally {
    timeout.mockRestore();
  }
}, 40_000);

test('compression cancellation closes the socket before ownership can forward the payload', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tersio-gateway-abort-owner-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  let entered = withResolvers<void>();
  let ownership = withResolvers<'owned'>();
  let probing = true;
  let receivedSignal: AbortSignal | undefined;
  const gate = await gateway(fakeHeadroom(dir), {
    ownershipCheck: async (_info, signal) => {
      if (probing) return 'owned';
      receivedSignal = signal;
      entered.resolve();
      return ownership.promise;
    },
  });
  probing = false;
  const connect = vi.spyOn(net, 'connect');
  try {
    const preaborted = new AbortController();
    const reason = new Error('cancelled by caller');
    preaborted.abort(reason);
    await expect(gate.compress({ messages: ['secret'] }, 'model', preaborted.signal)).rejects.toBe(reason);
    expect(connect).not.toHaveBeenCalled();

    const connecting = new AbortController();
    const duringConnect = gate.compress({ messages: ['secret'] }, 'model', connecting.signal);
    const connectingSocket = connect.mock.results.at(-1)?.value as net.Socket;
    connecting.abort(reason);
    await expect(duringConnect).rejects.toBe(reason);
    expect(connectingSocket.destroyed).toBe(true);

    const controller = new AbortController();
    const waiting = gate.compress({ messages: ['secret'] }, 'model', controller.signal);
    await entered.promise;
    const socket = connect.mock.results.at(-1)?.value as net.Socket;
    const closed = withResolvers<void>();
    socket.once('close', () => closed.resolve());
    controller.abort(reason);
    await expect(waiting).rejects.toBe(reason);
    await closed.promise;
    expect(receivedSignal?.aborted).toBe(true);
    expect(socket.destroyed).toBe(true);
    ownership.resolve('owned');
    await Promise.resolve();

    entered = withResolvers<void>();
    ownership = withResolvers<'owned'>();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    try {
      const timed = gate.compress({ messages: ['secret'] }, 'model');
      await entered.promise;
      const timedSocket = connect.mock.results.at(-1)?.value as net.Socket;
      deadline.abort(reason);
      await expect(timed).rejects.toBe(reason);
      expect(timedSocket.destroyed).toBe(true);
      ownership.resolve('owned');
      await Promise.resolve();
    } finally {
      timeout.mockRestore();
    }
    expect(existsSync(path.join(dir, 'compress-request.json'))).toBe(false);
  } finally {
    connect.mockRestore();
  }
});

test.skipIf(process.platform === 'win32')('cancelling macOS ownership stops its subprocess without forwarding', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tersio-gateway-mac-abort-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const pidFile = path.join(dir, 'lsof-pid');
  const script = path.join(dir, 'fake-lsof.mjs');
  const lsof = path.join(dir, 'lsof');
  writeFileSync(script, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);\n`);
  writeFileSync(lsof, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(lsof, 0o755);

  let probing = true;
  const gate = await gateway(fakeHeadroom(dir), {
    ownershipCheck: (info, signal) =>
      probing ? Promise.resolve('owned') : macOwnershipCheck(info, gate.childPid, undefined, undefined, signal),
  });
  probing = false;
  vi.stubEnv('PATH', `${dir}${path.delimiter}${process.env.PATH ?? ''}`);

  const controller = new AbortController();
  const reason = new Error('cancel macOS ownership');
  const pending = gate.compress({ messages: ['secret'] }, 'model', controller.signal);
  await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 3_000, interval: 10 });
  const pid = Number(readFileSync(pidFile, 'utf8'));
  controller.abort(reason);
  await expect(pending).rejects.toBe(reason);
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/), { timeout: 3_000, interval: 10 });
  expect(existsSync(path.join(dir, 'compress-request.json'))).toBe(false);
});

test('Windows ownership cancellation propagates to the PowerShell runner', async () => {
  const controller = new AbortController();
  const entered = withResolvers<void>();
  const reason = new Error('cancelled ownership');
  const pending = windowsOwnershipCheck(
    { localAddress: '127.0.0.1', localPort: 8787, remoteAddress: '127.0.0.1', remotePort: 12345 },
    42,
    async (_script, signal) => {
      entered.resolve();
      const result = withResolvers<string>();
      signal?.addEventListener('abort', () => result.reject(signal.reason), { once: true });
      return result.promise;
    },
    'win32',
    controller.signal,
  );
  await entered.promise;
  controller.abort(reason);
  await expect(pending).rejects.toBe(reason);
});

test('a TCP gate refuses to forward until the connection is proven owned by the child', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tersio-gateway-tcp-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const bin = fakeHeadroom(dir);
  let trusted = true;
  const owned = await gateway(bin, { ownershipCheck: async () => (trusted ? 'owned' : 'unowned') });
  expect(await owned.compress({ messages: [] }, 'model')).toEqual({ messages: [] });
  const sent = JSON.parse(readFileSync(path.join(dir, 'compress-request.json'), 'utf8'));
  expect(sent.remoteOptIn).toBeNull();
  trusted = false;
  await expect(owned.compress({ messages: [] }, 'model')).rejects.toThrow('not the Headroom child');

  const unowned = await startSessionGateway({
    bin,
    readyTimeoutMs: 8_000,
    ownershipCheck: async () => 'unowned',
  });
  expect(unowned.ok).toBe(false);
  expect(unowned.detail).toContain('not the Headroom child');

  const unknown = await startSessionGateway({
    bin,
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
  const bin = path.join(dir, 'marker-headroom.mjs');
  writeFileSync(
    bin,
    `#!/usr/bin/env node\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'spawned');\n`,
  );
  chmodSync(bin, 0o755);
  const conflict = await startSessionGateway({ bin, port });
  expect(conflict.ok).toBe(false);
  expect(conflict.detail).toContain(`${port} is already in use`);
  expect(existsSync(marker)).toBe(false);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const gate = await gateway(fakeHeadroom(dir), {
    port,
    ...(process.platform === 'linux' ? {} : { ownershipCheck: async () => 'owned' as const }),
  });
  expect(await gate.compress({ messages: [] }, 'model')).toEqual({ messages: [] });
});

test('dashboard exposes only read-only routes and a second session keeps its private child', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tersio-gateway-dashboard-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const reservation = net.createServer();
  await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const dashboardPort = (reservation.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const bin = fakeHeadroom(dir);
  const first = await startSessionGateway({
    bin,
    dashboardPort,
    ownershipCheck: async () => 'owned',
    readyTimeoutMs: 8_000,
  });
  expect(first.ok, first.detail).toBe(true);
  cleanup.push(() => first.gateway!.close());
  const url = `http://127.0.0.1:${dashboardPort}`;
  expect((await fetch(`${url}/dashboard/`)).status).toBe(200);
  expect((await fetch(`${url}/dashboard/settings`)).status).toBe(200);
  expect((await fetch(`${url}/settings/schema`)).status).toBe(200);
  expect((await fetch(`${url}/settings`, { method: 'POST', body: '{}' })).status).toBe(200);
  expect((await fetch(`${url}/settings/apply`, { method: 'POST', body: '{}' })).status).toBe(200);
  expect(
    (
      await fetch(`${url}/settings`, {
        method: 'POST',
        body: '{}',
        headers: { origin: 'https://evil.example' },
      })
    ).status,
  ).toBe(403);
  const foreignHost = await new Promise<number>((resolve, reject) => {
    request(
      { host: '127.0.0.1', port: dashboardPort, path: '/dashboard/', headers: { host: 'evil.example' } },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    )
      .on('error', reject)
      .end();
  });
  expect(foreignHost).toBe(403);
  expect((await fetch(`${url}/v1/models`)).status).toBe(403);
  expect((await fetch(`${url}/v1/compress`, { method: 'POST', body: '{}' })).status).toBe(403);
  expect((await fetch(`${url}/dashboard/settings`, { method: 'POST' })).status).toBe(403);
  const second = await startSessionGateway({
    bin,
    dashboardPort,
    ownershipCheck: async () => 'owned',
    readyTimeoutMs: 8_000,
  });
  expect(second.ok, second.detail).toBe(true);
  cleanup.push(() => second.gateway!.close());
  expect(second.warning).toContain('dashboard may show another session');
  expect(await second.gateway!.compress({ messages: [] }, 'model')).toEqual({ messages: [] });
  await first.gateway!.closeDashboard!();
  expect(await second.gateway!.openDashboard!()).toBeUndefined();
  expect((await fetch(`${url}/stats`)).status).toBe(200);
  await second.gateway!.closeDashboard!();
  expect(await first.gateway!.openDashboard!()).toBeUndefined();
});

test('the dashboard yields the shared port when a proxy start claims it', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tersio-gateway-yield-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  mkdirSync(home, { recursive: true });
  vi.stubEnv('TERSIO_HOME', home);
  const shared = await freePort();
  const dedicated = await freePort();
  const moves: string[] = [];
  const started = await startSessionGateway({
    bin: fakeHeadroom(dir),
    dashboardPort: shared,
    dashboardYieldPort: dedicated,
    onDashboardMoved: (url) => moves.push(url),
    ownershipCheck: async () => 'owned',
    readyTimeoutMs: 8_000,
  });
  expect(started.ok, started.detail).toBe(true);
  cleanup.push(() => started.gateway!.close());
  expect((await fetch(`http://127.0.0.1:${shared}/dashboard/`)).status).toBe(200);
  writeFileSync(path.join(home, 'headroom-proxy-request'), `${process.pid}:${shared}:${Date.now()}`);
  await vi.waitFor(
    async () => {
      expect((await fetch(`http://127.0.0.1:${dedicated}/dashboard/`)).status).toBe(200);
    },
    { timeout: 10_000, interval: 200 },
  );
  expect(moves).toEqual([`http://127.0.0.1:${dedicated}/dashboard/`]);
  await expect(fetch(`http://127.0.0.1:${shared}/dashboard/`)).rejects.toThrow(/fetch failed|ECONNREFUSED/i);
}, 30_000);

test('a claim from a dead start never moves the dashboard', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tersio-gateway-stale-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  mkdirSync(home, { recursive: true });
  vi.stubEnv('TERSIO_HOME', home);
  const shared = await freePort();
  const dedicated = await freePort();
  const started = await startSessionGateway({
    bin: fakeHeadroom(dir),
    dashboardPort: shared,
    dashboardYieldPort: dedicated,
    ownershipCheck: async () => 'owned',
    readyTimeoutMs: 8_000,
  });
  expect(started.ok, started.detail).toBe(true);
  cleanup.push(() => started.gateway!.close());
  writeFileSync(path.join(home, 'headroom-proxy-request'), `999999:${shared}:${Date.now()}`);
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  expect((await fetch(`http://127.0.0.1:${shared}/dashboard/`)).status).toBe(200);
  await expect(fetch(`http://127.0.0.1:${dedicated}/dashboard/`)).rejects.toThrow(/fetch failed|ECONNREFUSED/i);
}, 30_000);

test('a claim for another proxy port never moves the dashboard', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tersio-gateway-other-port-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  mkdirSync(home, { recursive: true });
  vi.stubEnv('TERSIO_HOME', home);
  const shared = await freePort();
  const dedicated = await freePort();
  const started = await startSessionGateway({
    bin: fakeHeadroom(dir),
    dashboardPort: shared,
    dashboardYieldPort: dedicated,
    ownershipCheck: async () => 'owned',
    readyTimeoutMs: 8_000,
  });
  expect(started.ok, started.detail).toBe(true);
  cleanup.push(() => started.gateway!.close());
  writeFileSync(path.join(home, 'headroom-proxy-request'), `${process.pid}:${shared + 1}:${Date.now()}`);
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  expect((await fetch(`http://127.0.0.1:${shared}/dashboard/`)).status).toBe(200);
  await expect(fetch(`http://127.0.0.1:${dedicated}/dashboard/`)).rejects.toThrow(/fetch failed|ECONNREFUSED/i);
}, 30_000);

test('a taken dashboard port starts the dashboard on the yield port', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tersio-gateway-taken-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  mkdirSync(home, { recursive: true });
  vi.stubEnv('TERSIO_HOME', home);
  const shared = await freePort();
  const dedicated = await freePort();
  const blocker = net.createServer();
  await new Promise<void>((resolve) => blocker.listen(shared, '127.0.0.1', () => resolve()));
  cleanup.push(async () => new Promise<void>((resolve) => blocker.close(() => resolve())));
  const started = await startSessionGateway({
    bin: fakeHeadroom(dir),
    dashboardPort: shared,
    dashboardYieldPort: dedicated,
    ownershipCheck: async () => 'owned',
    readyTimeoutMs: 8_000,
  });
  expect(started.ok, started.detail).toBe(true);
  cleanup.push(() => started.gateway!.close());
  expect(started.warning).toContain(`http://127.0.0.1:${dedicated}/dashboard/`);
  expect((await fetch(`http://127.0.0.1:${dedicated}/dashboard/`)).status).toBe(200);
}, 30_000);

test('Linux ownership rejects missing and ambiguous tuples', async () => {
  const info = { localAddress: '127.0.0.1', localPort: 8787, remoteAddress: '127.0.0.1', remotePort: 12345 };
  const row = '0: 0100007F:2253 0100007F:3039 01 00000000:00000000 00:00000000 00000000 1000 0 12345';
  expect(await linuxOwnershipCheck(info, process.pid, () => 'header\n')).toBe('unverifiable');
  expect(
    await linuxOwnershipCheck(info, process.pid, (file) =>
      file === 'net/tcp' ? `header\n${row}\n${row}` : 'header\n',
    ),
  ).toBe('unverifiable');
});

test.skipIf(process.platform !== 'linux')('IPv4 ownership works when IPv6 is unavailable', async () => {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  const accepted = new Promise<net.Socket>((resolve) => server.once('connection', resolve));
  const client = net.connect(port, '127.0.0.1');
  const socket = await accepted;
  try {
    const tuple = {
      localAddress: '127.0.0.1',
      localPort: port,
      remoteAddress: '127.0.0.1',
      remotePort: client.localPort!,
    };
    const readProc = (file: string): string => {
      if (file === 'net/tcp6') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return readFileSync(`/proc/${file}`, 'utf8');
    };
    expect(await linuxOwnershipCheck(tuple, process.pid, readProc)).toBe('owned');
  } finally {
    client.destroy();
    socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('macOS ownership checks the complete tuple and fails closed on ambiguity', async () => {
  const info = { localAddress: '127.0.0.1', localPort: 8787, remoteAddress: '127.0.0.1', remotePort: 12345 };
  const record = 'p42\nn127.0.0.1:8787->127.0.0.1:12345\n';
  expect(await macOwnershipCheck(info, 42, () => record)).toBe('owned');
  expect(await macOwnershipCheck(info, 42, () => record + record)).toBe('unverifiable');
  expect(
    await macOwnershipCheck(
      info,
      42,
      () => record,
      () => '1',
    ),
  ).toBe('owned');
  expect(
    await macOwnershipCheck(
      info,
      43,
      () => record,
      () => '43',
    ),
  ).toBe('owned');
  expect(await macOwnershipCheck(info, 42, () => 'p42\nn127.0.0.1:8787->127.0.0.1:12346\n')).toBe('unverifiable');
  expect(
    await macOwnershipCheck(
      info,
      43,
      () => record,
      () => '0',
    ),
  ).toBe('unowned');
  expect(
    await macOwnershipCheck(info, 42, () => {
      throw new Error('missing lsof');
    }),
  ).toBe('unverifiable');
});

test('closing the transport kills an unresponsive child before the OMP 2000 ms handler limit', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tersio-gateway-stop-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const gate = await gateway(fakeHeadroom(dir, true));
  const started = performance.now();
  await gate.close();
  expect(performance.now() - started).toBeLessThan(2_000);
  expect(() => process.kill(gate.childPid, 0)).toThrow(/ESRCH/);
}, 6_000);

test('the Windows four-tuple check fails closed on ambiguity, errors and a foreign owner', async () => {
  const info = { localAddress: '127.0.0.1', localPort: 5000, remoteAddress: '127.0.0.1', remotePort: 6000 };
  const run = (output: string) => vi.fn<() => Promise<string>>(async () => output);
  expect(await windowsOwnershipCheck(info, 42, run('OWNED'), 'win32')).toBe('owned');
  expect(await windowsOwnershipCheck(info, 42, run('UNOWNED'), 'win32')).toBe('unowned');
  expect(await windowsOwnershipCheck(info, 42, run('AMBIGUOUS'), 'win32')).toBe('unverifiable');
  expect(
    await windowsOwnershipCheck(
      info,
      42,
      vi.fn(async () => {
        throw new Error('no powershell');
      }),
      'win32',
    ),
  ).toBe('unverifiable');
  expect(await windowsOwnershipCheck(info, 42, run('OWNED'), 'linux')).toBe('unverifiable');
  const runner = run('OWNED');
  expect(await windowsOwnershipCheck({ ...info, localAddress: "x'; rm -rf" }, 42, runner, 'win32')).toBe(
    'unverifiable',
  );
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
  await expect(gate.compress({ messages: [] }, 'model')).rejects.toThrow(
    /the Headroom child (has exited|is not accepting connections)|ownership could not be verified/,
  );
});

test('a claim older than any start cannot move the dashboard even with a live pid', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tersio-gateway-old-claim-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  mkdirSync(home, { recursive: true });
  vi.stubEnv('TERSIO_HOME', home);
  const shared = await freePort();
  const dedicated = await freePort();
  const started = await startSessionGateway({
    bin: fakeHeadroom(dir),
    dashboardPort: shared,
    dashboardYieldPort: dedicated,
    ownershipCheck: async () => 'owned',
    readyTimeoutMs: 8_000,
  });
  expect(started.ok, started.detail).toBe(true);
  cleanup.push(() => started.gateway!.close());
  writeFileSync(path.join(home, 'headroom-proxy-request'), `${process.pid}:${shared}:${Date.now() - 10 * 60_000}`);
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  expect((await fetch(`http://127.0.0.1:${shared}/dashboard/`)).status).toBe(200);
}, 30_000);

test('the yield port never takes the shared port the proxy owns', async () => {
  vi.stubEnv('TERSIO_OMP_HEADROOM_DASHBOARD_PORT', '8787');
  try {
    expect(ompDashboardPort(8787)).not.toBe(8787);
  } finally {
    vi.unstubAllEnvs();
  }
});

test('a move with both ports taken reports the lost dashboard', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tersio-gateway-lost-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  mkdirSync(home, { recursive: true });
  vi.stubEnv('TERSIO_HOME', home);
  const shared = await freePort();
  const dedicated = await freePort();
  const warnings: string[] = [];
  const started = await startSessionGateway({
    bin: fakeHeadroom(dir),
    dashboardPort: shared,
    dashboardYieldPort: dedicated,
    onDashboardWarning: (detail) => warnings.push(detail),
    ownershipCheck: async () => 'owned',
    readyTimeoutMs: 8_000,
  });
  expect(started.ok, started.detail).toBe(true);
  cleanup.push(() => started.gateway!.close());
  const blocker = net.createServer();
  await new Promise<void>((resolve) => blocker.listen(dedicated, '127.0.0.1', () => resolve()));
  cleanup.push(async () => new Promise<void>((resolve) => blocker.close(() => resolve())));
  writeFileSync(path.join(home, 'headroom-proxy-request'), `${process.pid}:${shared}:${Date.now()}`);
  await vi.waitFor(() => expect(warnings).toHaveLength(1), { timeout: 10_000, interval: 200 });
  expect(warnings[0]).toContain('dashboard stopped');
  // The claimed port must stay free for the proxy.
  await expect(fetch(`http://127.0.0.1:${shared}/dashboard/`)).rejects.toThrow(/fetch failed|ECONNREFUSED/i);
}, 30_000);

test('the yield port search never returns the excluded port at the upper bound', () => {
  vi.stubEnv('TERSIO_OMP_HEADROOM_DASHBOARD_PORT', '65535');
  try {
    expect(ompDashboardPort(65535)).not.toBe(65535);
  } finally {
    vi.unstubAllEnvs();
  }
});

test('a litellm-shaped payload keeps its tools, tool-call ids, cache blocks, images and reasoning', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tersio-gateway-litellm-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const gate = await gateway(fakeHeadroom(dir));
  const payloads = [
    {
      model: 'actual',
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'rules', cache_control: { type: 'ephemeral' } }] },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          ],
        },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'calling' }],
          tool_calls: [
            { id: 'call_a', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } },
            { id: 'call_b', type: 'function', function: { name: 'read', arguments: '{"path":"b"}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call_a', content: 'A' },
        { role: 'tool', tool_call_id: 'call_b', content: 'B' },
      ],
      tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }],
      parallel_tool_calls: true,
    },
    {
      model: 'actual',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] },
        { type: 'reasoning', encrypted_content: 'opaque', summary: [] },
        { type: 'function_call', call_id: 'call_c', name: 'read', arguments: '{}' },
      ],
      previous_response_id: 'resp_1',
      store: false,
    },
  ];
  for (const payload of payloads) {
    // Snapshot before the call: comparing against the same object afterwards hides in-place mutation.
    const original = structuredClone(payload);
    expect(await gate.compress(payload, 'fallback', undefined, 'session-key')).toEqual(original);
    expect(payload).toEqual(original);
    expect(JSON.parse(readFileSync(path.join(dir, 'compress-request.json'), 'utf8')).body).toEqual({
      ...original,
      config: { session_id: 'session-key' },
      gateway: { can_redrive: false, can_relay_response: false },
    });
  }
});
