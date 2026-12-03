import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { withResolvers } from '../../extensions/shared/utils.ts';

const bwrap = process.env.TERSIO_TEST_BWRAP_BIN;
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

// Both servers and OMP run inside a network namespace with fixture-only credentials.
test.skipIf(!bwrap || !omp || process.platform !== 'linux').each([
  [401, 'openai-completions'],
  [404, 'openai-responses'],
] as const)(
  'OMP leaves a %i %s fallback direct instead of creating an unsafe Headroom route',
  async (primaryStatus, primaryApi) => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-omp-fallback-'));
    const script = path.join(home, 'fixture.cjs');
    writeFileSync(script, String.raw`
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const [omp, extension, home, primaryStatus, primaryApi] = process.argv.slice(2);
const requests = [];
let proxyRequests = 0;
const upstream = http.createServer((req, res) => {
  req.resume();
  if (req.method !== 'POST') { res.writeHead(200).end(); return; }
  requests.push({ path: req.url, auth: req.headers.authorization });
  if (req.url.startsWith('/primary/')) {
    res.writeHead(Number(primaryStatus), { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: Number(primaryStatus) === 404
      ? { message: 'Not found', type: 'not_found_error', code: 'not_found' }
      : { message: 'Unauthorized', type: 'authentication_error', code: 'invalid_api_key' } }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end('data: {"id":"fixture","object":"chat.completion.chunk","created":1,"model":"fake-deepseek","choices":[{"index":0,"delta":{"role":"assistant","content":"fixture fallback success"},"finish_reason":null}]}\n\ndata: {"id":"fixture","object":"chat.completion.chunk","created":1,"model":"fake-deepseek","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
});
const proxy = http.createServer((req, res) => {
  proxyRequests++;
  req.resume();
  res.writeHead(502).end();
});
(async () => {
  upstream.listen(0, '127.0.0.1');
  proxy.listen(0, '127.0.0.1');
  await Promise.all([once(upstream, 'listening'), once(proxy, 'listening')]);
  const target = 'http://127.0.0.1:' + upstream.address().port;
  const proxyUrl = 'http://127.0.0.1:' + proxy.address().port;
  const agent = path.join(home, 'agent');
  const binDir = path.join(home, 'bin');
  fs.mkdirSync(agent, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.join(home, '.tersio'), { recursive: true });
  fs.writeFileSync(path.join(binDir, 'headroom'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, 'pgrep'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const settings = JSON.stringify({ headroomDefault: 'on' });
  const config = 'modelRoles:\n  default: fixtureprimary/model-primary\nretry:\n  enabled: true\n  modelFallback: true\n  fallbackOn: any\n  fallbackRevertPolicy: never\n  maxRetries: 1\n  baseDelayMs: 1\n  fallbackChains:\n    fixtureprimary/model-primary:\n      - commandcode/fake-deepseek\n';
  fs.writeFileSync(path.join(home, '.tersio', 'settings.json'), settings);
  fs.writeFileSync(path.join(agent, 'config.yml'), config);
  const models = 'providers:\n  fixtureprimary:\n    api: ' + primaryApi + '\n    apiKey: PRIMARY_FIXTURE_KEY\n    baseUrl: ' + target + '/primary/v1\n    models:\n      - id: model-primary\n        contextWindow: 32768\n        maxTokens: 1024\n  commandcode:\n    api: openai-completions\n    apiKey: COMMAND_FIXTURE_KEY\n    baseUrl: ' + target + '/command/v1\n    models:\n      - id: fake-deepseek\n        contextWindow: 32768\n        maxTokens: 1024\n';
  fs.writeFileSync(path.join(agent, 'models.yml'), models);
  const args = ['--no-lsp', '--no-skills', '--no-rules', '--no-context-files', '--no-extensions', '--no-session', '--no-title', '--tools', 'read', '--extension', extension, '--model', 'fixtureprimary/model-primary', '--print', 'Reply with one word.'];
  const child = spawn(omp, args, {
    cwd: home, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: binDir + ':/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(home, '.cache'), XDG_DATA_HOME: path.join(home, '.local/share'), PI_CODING_AGENT_DIR: agent, TERSIO_HOME: path.join(home, '.tersio'), TERSIO_HEADROOM_BIN: path.join(binDir, 'headroom'), TERSIO_HEADROOM_PROXY_URL: proxyUrl, PRIMARY_FIXTURE_KEY: 'fixture-primary-token', COMMAND_FIXTURE_KEY: 'fixture-command-token', DO_NOT_TRACK: '1' },
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const [code] = await once(child, 'close');
  if (code !== 0) throw new Error('OMP exited ' + code + ': ' + output);
  const closed = [once(upstream, 'close'), once(proxy, 'close')];
  upstream.close();
  proxy.close();
  await Promise.all(closed);
  const unchanged = fs.readFileSync(path.join(agent, 'models.yml'), 'utf8') === models &&
    fs.readFileSync(path.join(agent, 'config.yml'), 'utf8') === config &&
    fs.readFileSync(path.join(home, '.tersio', 'settings.json'), 'utf8') === settings;
  process.stdout.write(JSON.stringify({ output, requests, proxyRequests, unchanged }));
})().catch(error => { console.error(error); process.exitCode = 1; });
`);
    let child: FixtureChild | undefined;
    try {
      child = capture(spawn(bwrap!, [
        '--unshare-net', '--ro-bind', '/', '/', '--bind', home, home, '--proc', '/proc', '--dev', '/dev',
        '--chdir', home, '--', process.execPath, script, omp!, extension, home, String(primaryStatus), primaryApi,
      ], {
        cwd: home, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(home, '.cache') },
      }));
      const result = JSON.parse(await readOutput(child, 'isolated OMP fallback', 30_000)) as {
        output: string;
        requests: Array<{ path: string; auth: string }>;
        proxyRequests: number;
        unchanged: boolean;
      };
      expect(result.output).toContain('fixture fallback success');
      expect(result.requests).toContainEqual({
        path: primaryApi === 'openai-responses' ? '/primary/v1/responses' : '/primary/v1/chat/completions',
        auth: 'Bearer fixture-primary-token',
      });
      expect(result.requests).toContainEqual({ path: '/command/v1/chat/completions', auth: 'Bearer fixture-command-token' });
      expect(result.proxyRequests).toBe(0);
      expect(result.unchanged).toBe(true);
    } finally {
      if (child) await stop(child);
      rmSync(home, { recursive: true, force: true });
    }
  },
  45_000,
);

test.skipIf(!bwrap || !headroom || process.platform !== 'linux')(
  'Headroom rejects an unallowlisted private upstream instead of forwarding its credentials',
  async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-headroom-guard-'));
    const script = path.join(home, 'fixture.cjs');
    writeFileSync(script, String.raw`
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const [headroom, home] = process.argv.slice(2);
const socket = path.join(home, 'proxy.sock');
let posts = 0;
let tokenSeen = false;
let promptSeen = false;
const upstream = http.createServer((req, res) => {
  if (req.method === 'POST') posts++;
  const metadata = (req.url || '') + JSON.stringify(req.headers);
  tokenSeen ||= metadata.includes('fixture-token');
  promptSeen ||= metadata.includes('fixture-private-prompt');
  let body = '';
  req.setEncoding('utf8');
  req.on('data', chunk => {
    body += chunk;
    tokenSeen ||= body.includes('fixture-token');
    promptSeen ||= body.includes('fixture-private-prompt');
  });
  req.on('end', () => res.writeHead(200).end());
  req.on('error', () => res.destroy());
});
async function request(route, headers, body) {
  const req = http.request({ socketPath: socket, path: route, method: body ? 'POST' : 'GET', headers, agent: false });
  req.setTimeout(500, () => req.destroy(new Error('fixture request timed out')));
  const response = once(req, 'response');
  req.end(body);
  const [res] = await response;
  const ended = once(res, 'end');
  res.resume();
  await ended;
  return res.statusCode;
}
(async () => {
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const target = 'http://127.0.0.1:' + upstream.address().port;
  const proxy = spawn(headroom, ['proxy', '--uds', socket, '--workers', '1', '--openai-api-url', target,
    '--anthropic-api-url', target, '--gemini-api-url', target, '--cloudcode-api-url', target,
    '--vertex-api-url', target, '--stateless', '--no-telemetry', '--no-tray',
    '--no-subscription-tracking', '--disable-kompress'], {
    cwd: home, stdio: ['ignore', 'ignore', 'pipe'],
    env: { PATH: '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_CACHE_HOME: path.join(home, '.cache'), HEADROOM_BEACON: 'off', DO_NOT_TRACK: '1',
      HEADROOM_EAGER_PRELOAD_TIMEOUT_SECONDS: '0' },
  });
  let errors = '';
  proxy.stderr.on('data', chunk => { errors = (errors + chunk).slice(-4000); });
  let status;
  try {
    let ready = false;
    // The real proxy opens its socket asynchronously; fake timers cannot drive that subprocess.
    for (let i = 0; i < 200 && proxy.exitCode === null; i++) {
      try { if (await request('/readyz') === 200) { ready = true; break; } } catch {}
      await delay(100);
    }
    if (!ready) throw new Error('fixture proxy failed to start: ' + errors);
    status = await request('/v1/chat/completions',
      { 'content-type': 'application/json', authorization: 'Bearer fixture-token', 'x-headroom-base-url': target + '/private' },
      JSON.stringify({ model: 'fixture', messages: [{ role: 'user', content: 'fixture-private-prompt' }] }));
  } finally {
    if (proxy.exitCode === null && proxy.signalCode === null) {
      const exited = once(proxy, 'close');
      proxy.kill('SIGTERM');
      await exited;
    }
    const closed = once(upstream, 'close');
    upstream.close();
    await closed;
  }
  process.stdout.write(JSON.stringify({ status, posts, tokenSeen, promptSeen }));
})().catch(error => { console.error(error); process.exitCode = 1; });
`);
    let child: FixtureChild | undefined;
    try {
      child = capture(spawn(bwrap!, [
        '--unshare-net', '--ro-bind', '/', '/', '--bind', home, home, '--proc', '/proc', '--dev', '/dev',
        '--chdir', home, '--', process.execPath, script, headroom!, home,
      ], {
        cwd: home, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(home, '.cache') },
      }));
      const result = JSON.parse(await readOutput(child, 'isolated Headroom guard', 30_000)) as {
        status: number;
        posts: number;
        tokenSeen: boolean;
        promptSeen: boolean;
      };
      expect(result.status).toBe(400);
      expect(result.posts).toBe(0);
      expect(result.tokenSeen).toBe(false);
      expect(result.promptSeen).toBe(false);
    } finally {
      if (child) await stop(child);
      rmSync(home, { recursive: true, force: true });
    }
  },
  45_000,
);
