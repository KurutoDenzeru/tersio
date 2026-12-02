import {type ChildProcess, spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {expect, test} from 'vitest';
import {withResolvers} from '../../extensions/shared/utils.ts';

const headroom = process.env.TERSIO_TEST_HEADROOM_BIN;
const omp = process.env.TERSIO_TEST_OMP_BIN;
const extension = fileURLToPath(new URL('../../extensions/headroom/headroom.ts', import.meta.url));

interface FixtureChild {
  child: ChildProcess;
  closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  output: string;
  error?: Error;
  signalError?: Error;
  stopped?: boolean;
}

function signalGroup(fixture: FixtureChild, signal: NodeJS.Signals): void {
  if (!fixture.child.pid) return;
  try {
    process.kill(-fixture.child.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      fixture.signalError ??= error as Error;
      fixture.child.kill(signal);
    }
  }
}

function capture(child: ChildProcess, outputLimit = Infinity): FixtureChild {
  const { promise: closed, resolve } = withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  const fixture: FixtureChild = { child, closed, output: '' };
  child.once('close', (code, signal) => resolve({ code, signal }));
  child.on('error', (error) => { fixture.error ??= error; });
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on('data', (chunk: Buffer) => {
      fixture.output += chunk.toString();
      if (fixture.output.length > outputLimit) fixture.output = fixture.output.slice(-outputLimit);
    });
    stream?.on('error', (error) => {
      fixture.error ??= error;
      signalGroup(fixture, 'SIGKILL');
    });
  }
  return fixture;
}

// Real subprocesses need wall-clock watchdogs; fake timers cannot drive their startup or exit.
// Each fixture child owns a process group, so cleanup never searches for other people's processes.
async function stop(fixture: FixtureChild): Promise<void> {
  if (fixture.stopped) return;
  signalGroup(fixture, 'SIGTERM');
  const { promise: deadline, reject } = withResolvers<never>();
  const forceTimer = setTimeout(() => {
    signalGroup(fixture, 'SIGKILL');
    fixture.child.stdout?.destroy();
    fixture.child.stderr?.destroy();
  }, 3_000);
  const deadlineTimer = setTimeout(() => reject(new Error('Fixture process did not close')), 5_000);
  try {
    await Promise.race([fixture.closed, deadline]);
  } finally {
    clearTimeout(forceTimer);
    clearTimeout(deadlineTimer);
    signalGroup(fixture, 'SIGKILL');
  }
  fixture.stopped = true;
  if (fixture.signalError) throw fixture.signalError;
}

async function readOutput(fixture: FixtureChild, name: string, timeoutMs: number): Promise<string> {
  const { promise: deadline, reject } = withResolvers<never>();
  const timer = setTimeout(() => reject(new Error(`${name} timed out after ${timeoutMs}ms: ${fixture.output}`)), timeoutMs);
  try {
    const { code, signal } = await Promise.race([fixture.closed, deadline]);
    if (fixture.error) throw fixture.error;
    if (code !== 0) throw new Error(`${name} exited ${code ?? signal}: ${fixture.output}`);
    return fixture.output;
  } finally {
    clearTimeout(timer);
    await stop(fixture);
  }
}

function directRequest(options: http.RequestOptions, timeoutMs: number, body?: string): Promise<number> {
  const { promise, resolve, reject } = withResolvers<number>();
  const request = http.request(
    { ...options, agent: false, signal: AbortSignal.timeout(timeoutMs) },
    (response) => {
      response.on('error', reject);
      response.on('aborted', () => reject(new Error('Fixture response aborted')));
      response.on('end', () => resolve(response.statusCode ?? 0));
      response.resume();
    },
  );
  request.on('error', reject);
  request.end(body);
  return promise;
}

function startProxy(
  bin: string, home: string, socket: string, upstream: string, allowed?: string,
): FixtureChild {
  return capture(spawn(bin, [
    'proxy', '--uds', socket, '--workers', '1',
    '--openai-api-url', upstream, '--anthropic-api-url', upstream,
    '--gemini-api-url', upstream, '--cloudcode-api-url', upstream, '--vertex-api-url', upstream,
    '--stateless', '--no-telemetry', '--no-tray', '--no-subscription-tracking', '--disable-kompress',
  ], {
    cwd: home,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_CACHE_HOME: path.join(home, '.cache'), HEADROOM_BEACON: 'off', DO_NOT_TRACK: '1',
      HEADROOM_EAGER_PRELOAD_TIMEOUT_SECONDS: '0',
      ...(allowed ? { HEADROOM_ALLOWED_BASE_URLS: allowed } : {}),
    },
  }), 10_000);
}

async function waitForProxy(fixture: FixtureChild, socket: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && !fixture.error && fixture.child.exitCode === null && fixture.child.signalCode === null) {
    try {
      const status = await directRequest({ socketPath: socket, path: '/readyz' }, 500);
      if (status >= 200 && status < 300) return;
    } catch {
      // The proxy's socket may not exist until startup finishes.
    }
    await delay(100);
  }
  throw new Error(`Headroom did not start: ${fixture.error?.message ?? fixture.output}`);
}

function runOmp(bin: string, home: string, proxy: string): Promise<string> {
  const args = [
    '--offline', '--no-lsp', '--no-skills', '--no-rules', '--no-context-files', '--no-extensions',
    '--no-session', '--no-title', '--tools', 'read', '--extension', extension,
    '--model', 'fixture/model-one', '--api-key', 'fixture-token', '--print', 'Say hello.',
  ];
  const binDir = path.join(home, 'bin');
  const child = spawn(bin, args, {
    cwd: home,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: `${binDir}:/usr/bin:/bin`, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_CACHE_HOME: path.join(home, '.cache'), PI_CODING_AGENT_DIR: path.join(home, 'agent'),
      TERSIO_HOME: path.join(home, '.tersio'), TERSIO_HEADROOM_BIN: path.join(binDir, 'headroom'),
      TERSIO_HEADROOM_PROXY_URL: proxy,
    },
  });
  return readOutput(capture(child), 'OMP', 20_000);
}

function forwardToSocket(
  socket: string, req: http.IncomingMessage, res: http.ServerResponse, record: (error: Error) => void,
): void {
  let upstream: http.IncomingMessage | undefined;
  const peer = http.request({ socketPath: socket, method: req.method, path: req.url, headers: req.headers, agent: false }, (response) => {
    upstream = response;
    response.on('error', (error) => { record(error); res.destroy(); });
    if (res.destroyed) { response.resume(); return; }
    res.writeHead(response.statusCode ?? 502, response.headers);
    response.pipe(res);
  });
  req.on('error', (error) => { record(error); peer.destroy(); res.destroy(); });
  res.on('error', (error) => { record(error); req.destroy(); peer.destroy(); });
  res.on('close', () => {
    if (!res.writableFinished) {
      // Clients can stop reading a probe or stream; drain instead of aborting the upstream.
      upstream?.unpipe(res);
      upstream?.resume();
    }
  });
  peer.on('error', (error) => { record(error); req.destroy(); res.destroy(); });
  req.pipe(peer);
}

function closeServer(server: http.Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  const { promise, resolve, reject } = withResolvers<void>();
  server.close((error) => error ? reject(error) : resolve());
  server.closeAllConnections();
  return promise;
}

test.skipIf(process.platform === 'win32')('captures output written after the child exits', async () => {
  const script = `
    const { spawn } = require('node:child_process');
    const late = "const parent = Number(process.argv[1]); const timer = setInterval(() => { if (process.ppid !== parent) { clearInterval(timer); process.stdout.write('late'); } }, 10)";
    const child = spawn(process.execPath, ['-e', late, String(process.pid)], { stdio: ['ignore', 1, 2] });
    child.unref();
    process.stdout.write('early');
  `;
  const fixture = capture(spawn(process.execPath, ['-e', script], {
    detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: {},
  }));
  await expect(readOutput(fixture, 'Fixture', 5_000)).resolves.toBe('earlylate');
}, 12_000);

for (const stream of ['stdout', 'stderr'] as const) {
  test.skipIf(process.platform === 'win32')(`reports ${stream} stream errors and stops the child`, async () => {
    const fixture = capture(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000)'], {
      detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: {},
    }));
    try {
      await once(fixture.child, 'spawn');
      fixture.child[stream]!.emit('error', new Error(`Fixture ${stream} error`));
      await expect(readOutput(fixture, 'Fixture', 5_000)).rejects.toThrow(`Fixture ${stream} error`);
    } finally {
      await stop(fixture);
    }
  }, 12_000);
}

test.skipIf(process.platform === 'win32')('drains canceled clients but reports broken upstreams', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-http-forward-'));
  const socket = path.join(home, 'upstream.sock');
  const errors: Error[] = [];
  const reported = withResolvers<Error>();
  const record = (error: Error): void => { errors.push(error); reported.resolve(error); };
  const backend = http.createServer((req, res) => {
    if (req.url !== '/before') res.write('prefix');
  });
  const forwarder = http.createServer((req, res) => forwardToSocket(socket, req, res, record));
  // Real sockets need a wall-clock watchdog.
  const signal = AbortSignal.timeout(5_000);
  try {
    backend.listen(socket);
    await once(backend, 'listening', { signal });
    forwarder.listen(0, '127.0.0.1');
    await once(forwarder, 'listening', { signal });
    const address = forwarder.address();
    if (!address || typeof address === 'string') throw new Error('No forwarder port');

    for (const pathname of ['/before', '/after']) {
      const backendRequest = once(backend, 'request', { signal });
      const forwardedRequest = once(forwarder, 'request', { signal });
      const client = http.get({ host: '127.0.0.1', port: address.port, path: pathname, agent: false });
      const response = pathname === '/after' ? once(client, 'response', { signal }) : undefined;
      const [, source] = await backendRequest as [http.IncomingMessage, http.ServerResponse];
      const [, downstream] = await forwardedRequest as [http.IncomingMessage, http.ServerResponse];
      const sourceClosed = once(source, 'close', { signal });
      const downstreamClosed = once(downstream, 'close', { signal });
      if (response) {
        const [incoming] = await response as [http.IncomingMessage];
        await once(incoming, 'data', { signal });
        incoming.destroy();
      } else {
        const clientError = once(client, 'error', { signal });
        client.destroy();
        await clientError;
      }
      await downstreamClosed;
      source.end('remainder');
      await sourceClosed;
      expect(source.writableFinished).toBe(true);
      expect(errors).toEqual([]);
    }

    const backendRequest = once(backend, 'request', { signal });
    const client = http.get({ host: '127.0.0.1', port: address.port, path: '/broken', agent: false });
    const response = once(client, 'response', { signal });
    const [, source] = await backendRequest as [http.IncomingMessage, http.ServerResponse];
    const [incoming] = await response as [http.IncomingMessage];
    await once(incoming, 'data', { signal });
    const clientError = once(incoming, 'error', { signal });
    source.destroy();
    const error = await Promise.race([
      reported.promise,
      once(signal, 'abort').then(() => { throw new Error('Upstream error was not reported'); }),
    ]);
    expect(error).toMatchObject({ code: 'ECONNRESET' });
    await clientError;
  } finally {
    const results = await Promise.allSettled([
      Promise.resolve().then(() => closeServer(forwarder)),
      Promise.resolve().then(() => closeServer(backend)),
    ]);
    rmSync(home, { recursive: true, force: true });
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
}, 10_000);

// Opt in only with known binaries; subprocesses receive no user credentials or configuration.
test.skipIf(!headroom || !omp || process.platform === 'win32')(
  'OMP routes an OpenAI request through real Headroom to an isolated upstream',
  async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-headroom-http-'));
    const requests: Array<{ url: string | undefined; body: string }> = [];
    const errors: Error[] = [];
    let cleaning = false;
    const record = (error: Error): void => { if (!cleaning) errors.push(error); };
    const upstream = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('error', (error) => { record(error); res.destroy(); });
      res.on('error', (error) => { record(error); req.destroy(); });
      req.on('data', (chunk: string) => { body += chunk; });
      req.on('end', () => {
        if (req.method === 'POST') requests.push({ url: req.url, body });
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: {"id":"fixture","object":"chat.completion.chunk","created":1,"model":"model-one","choices":[{"index":0,"delta":{"role":"assistant","content":"hello from fixture"},"finish_reason":null}]}\n\ndata: {"id":"fixture","object":"chat.completion.chunk","created":1,"model":"model-one","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      });
    });
    upstream.on('error', record);
    const socket = path.join(home, 'proxy.sock');
    const forwarded: Array<{ url: string | undefined; upstream: string | undefined }> = [];
    // Keep the listener bound for the whole test, so it can never reach another process's port.
    const forwarder = http.createServer((req, res) => {
      if (req.method === 'POST') {
        const value = req.headers['x-headroom-base-url'];
        forwarded.push({ url: req.url, upstream: typeof value === 'string' ? value : undefined });
      }
      forwardToSocket(socket, req, res, record);
    });
    forwarder.on('error', record);
    let child: FixtureChild | undefined;
    try {
      const binDir = path.join(home, 'bin');
      mkdirSync(binDir);
      // OMP may probe recovery, but cannot start another proxy or discover external processes.
      writeFileSync(path.join(binDir, 'headroom'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      writeFileSync(path.join(binDir, 'pgrep'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

      upstream.listen(0, '127.0.0.1');
      await once(upstream, 'listening');
      const upstreamAddress = upstream.address();
      if (!upstreamAddress || typeof upstreamAddress === 'string') throw new Error('No upstream port');
      const target = `http://127.0.0.1:${upstreamAddress.port}`;
      forwarder.listen(0, '127.0.0.1');
      await once(forwarder, 'listening');
      const proxyAddress = forwarder.address();
      if (!proxyAddress || typeof proxyAddress === 'string') throw new Error('No proxy port');
      const proxy = `http://127.0.0.1:${proxyAddress.port}`;

      child = startProxy(headroom!, home, socket, target);
      await waitForProxy(child, socket);
      const httpAgent = http.globalAgent;
      const connect = httpAgent.createConnection;
      let denied: Promise<number>;
      try {
        httpAgent.createConnection = () => { throw new Error('Ambient HTTP agent was used'); };
        denied = directRequest({
          host: '127.0.0.1',
          port: proxyAddress.port,
          path: '/v1/chat/completions',
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-headroom-base-url': target },
        }, 5_000, JSON.stringify({ model: 'model-one', messages: [{ role: 'user', content: 'fixture' }] }));
      } finally {
        httpAgent.createConnection = connect;
      }
      expect(await denied).toBe(400);
      expect(requests).toEqual([]);
      await stop(child);
      if (child.error) throw child.error;
      child = undefined;
      rmSync(socket, { force: true });
      child = startProxy(headroom!, home, socket, target, target);
      await waitForProxy(child, socket);
      forwarded.length = 0;

      const agent = path.join(home, 'agent');
      mkdirSync(agent, { recursive: true });
      mkdirSync(path.join(home, '.tersio'), { recursive: true });
      writeFileSync(path.join(home, '.tersio', 'settings.json'), JSON.stringify({ headroomDefault: 'on' }));
      writeFileSync(path.join(agent, 'config.yml'), 'modelRoles:\n  default: fixture/model-one\n');
      writeFileSync(path.join(agent, 'models.yml'), `providers:\n  fixture:\n    api: openai-completions\n    auth: none\n    baseUrl: ${target}/provider/v1\n    models:\n    - id: model-one\n      contextWindow: 32768\n      maxTokens: 1024\n`);

      const output = await runOmp(omp!, home, proxy);
      expect(output).toContain('hello from fixture');
      expect(forwarded).toContainEqual({ url: '/v1/chat/completions', upstream: `${target}/provider` });
      const request = requests.find((entry) => entry.url === '/provider/v1/chat/completions');
      expect(request).toBeDefined();
      expect(JSON.parse(request!.body)).toMatchObject({ model: 'model-one', stream: true });
      expect(errors).toEqual([]);
    } finally {
      cleaning = true;
      const results = await Promise.allSettled([
        child ? stop(child) : Promise.resolve(),
        Promise.resolve().then(() => closeServer(forwarder)),
        Promise.resolve().then(() => closeServer(upstream)),
      ]);
      rmSync(home, { recursive: true, force: true });
      for (const result of results) if (result.status === 'rejected') throw result.reason;
      if (child?.error) throw child.error;
    }
  },
  90_000,
);
