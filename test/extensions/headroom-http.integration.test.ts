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
  let cleanupFailure: unknown;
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
    // A throw here would replace the test's own failure, so the reason is held and raised after.
    cleanupFailure = results.find((result) => result.status === 'rejected')?.reason;
  }
  if (cleanupFailure !== undefined) throw cleanupFailure;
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
  const wrapper = path.join(home, 'headroom-fixture.ts');
  fs.writeFileSync(wrapper, 'import extension from ' + JSON.stringify(extension) + ';\nexport default (...args: Parameters<typeof extension>) => { console.error("fixture-headroom-loaded"); return extension(...args); };\n');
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
  const args = ['--no-lsp', '--no-skills', '--no-rules', '--no-context-files', '--no-extensions', '--no-session', '--no-title', '--tools', 'read', '--extension', wrapper, '--model', 'fixtureprimary/model-primary', '--print', 'Reply with one word.'];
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
      expect(result.output).toContain('fixture-headroom-loaded');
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

// The network namespace prevents the real clients from reaching any non-fixture service.
test.skipIf(!bwrap || !headroom || !omp || process.platform !== 'linux')(
  'OMP routes Codex and OpenAI fallback through real Headroom and fails closed when it stops',
  async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-omp-headroom-e2e-'));
    const script = path.join(home, 'fixture.cjs');
    writeFileSync(path.join(home, 'sitecustomize.py'), String.raw`
import httpx
original_send = httpx.AsyncClient.send
async def send(self, request, *args, **kwargs):
    if request.url.host == "chatgpt.com":
        request.headers["x-fixture-original-url"] = str(request.url)
        request.url = httpx.URL("http://127.0.0.1:" + __import__("os").environ["FIXTURE_UPSTREAM_PORT"] + request.url.raw_path.decode())
    return await original_send(self, request, *args, **kwargs)
httpx.AsyncClient.send = send
`);
    writeFileSync(script, String.raw`
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const [omp, headroom, home, node] = process.argv.slice(2);
const token = 'synthetic.' + Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'synthetic-account' } })).toString('base64url') + '.signature';
const requests = [];
let proxyPosts = 0;
let rejectCodex = false;
const events = [
  { type: 'response.created', response: { id: 'r1' } },
  { type: 'response.output_item.added', output_index: 0, item: { id: 'm1', type: 'message', role: 'assistant', content: [] } },
  { type: 'response.content_part.added', item_id: 'm1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } },
  { type: 'response.output_text.delta', item_id: 'm1', output_index: 0, content_index: 0, delta: 'FIXTURE_OK' },
  { type: 'response.output_item.done', output_index: 0, item: { id: 'm1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'FIXTURE_OK' }] } },
  { type: 'response.completed', response: { id: 'r1', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
];
const upstream = http.createServer((req, res) => {
  if (req.method !== 'POST') { req.resume(); res.writeHead(200, { 'content-type': 'application/json' }).end('{}'); return; }
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    const payload = JSON.parse(body);
    requests.push({ path: req.url, original: req.headers['x-fixture-original-url'], account: req.headers['chatgpt-account-id'],
      auth: req.headers.authorization, store: payload.store, stream: payload.stream });
    if (rejectCodex && req.headers['x-fixture-original-url']) {
      res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'fixture rejection', type: 'authentication_error', code: 'invalid_api_key' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
  });
});
function listen(server) {
  server.listen(0, '127.0.0.1');
  return once(server, 'listening').then(() => server.address().port);
}
(async () => {
  const upstreamPort = await listen(upstream);
  const reserved = http.createServer();
  const headroomPort = await listen(reserved);
  await new Promise(resolve => reserved.close(resolve));
  const relay = http.createServer((req, res) => {
    if (req.method === 'POST') proxyPosts++;
    const target = http.request({ host: '127.0.0.1', port: headroomPort, path: req.url, method: req.method, headers: req.headers }, response => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    target.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(target);
  });
  const relayPort = await listen(relay);
  const proxyUrl = 'http://127.0.0.1:' + relayPort + '/v1';
  const agent = path.join(home, 'agent');
  fs.mkdirSync(agent, { recursive: true });
  fs.writeFileSync(path.join(agent, 'config.yml'), 'modelRoles:\n  default: openai-codex/gpt-5\nretry:\n  enabled: true\n  modelFallback: true\n  fallbackOn: any\n  fallbackRevertPolicy: never\n  maxRetries: 1\n  baseDelayMs: 1\n  fallbackChains:\n    openai-codex/gpt-5:\n      - fixtureopenai/fixture-model\n');
  fs.writeFileSync(path.join(agent, 'models.yml'), 'providers:\n  fixtureopenai:\n    api: openai-responses\n    apiKey: FIXTURE_OPENAI_KEY\n    baseUrl: ' + proxyUrl + '\n    models:\n      - id: fixture-model\n        contextWindow: 32768\n        maxTokens: 1024\n');
  const ext = path.join(home, 'codex.ts');
  fs.writeFileSync(ext, "import { streamOpenAICodexResponses } from '@oh-my-pi/pi-ai/providers/openai-codex-responses';\nexport default function(pi) { pi.registerProvider('openai-codex', { baseUrl: " + JSON.stringify(proxyUrl) + ", api: 'openai-codex-responses', apiKey: process.env.TOKEN, models: [{ id: 'gpt-5', name: 'Fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1024 }], stream(model, context, options) { return streamOpenAICodexResponses(model, context, options); } }); }\n");
  const env = { PATH: [path.dirname(omp), path.dirname(headroom), path.dirname(node), '/usr/bin', '/bin'].join(':'), HOME: home,
    XDG_CONFIG_HOME: path.join(home, 'config'), XDG_CACHE_HOME: path.join(home, 'cache'), XDG_DATA_HOME: path.join(home, 'data'),
    PI_CODING_AGENT_DIR: agent, PYTHONPATH: home, PYTHONDONTWRITEBYTECODE: '1', NO_PROXY: '*', no_proxy: '*',
    HEADROOM_TELEMETRY: 'off', HEADROOM_BEACON: 'off', HEADROOM_EAGER_PRELOAD_TIMEOUT_SECONDS: '0',
    DO_NOT_TRACK: '1', PI_CODEX_WEBSOCKET: '0', TOKEN: token, FIXTURE_OPENAI_KEY: 'synthetic-openai-key',
    FIXTURE_UPSTREAM_PORT: String(upstreamPort) };
  const proxy = spawn(headroom, ['proxy', '--host', '127.0.0.1', '--port', String(headroomPort), '--openai-api-url', 'http://127.0.0.1:' + upstreamPort,
    '--stateless', '--no-telemetry', '--no-subscription-tracking', '--no-cache', '--no-rate-limit', '--no-embedding-server', '--retry-max-attempts', '1'], { cwd: home, env, stdio: ['ignore', 'ignore', 'pipe'] });
  let errors = '';
  proxy.stderr.on('data', chunk => { errors = (errors + chunk).slice(-6000); });
  async function run() {
    const child = spawn(omp, ['--cwd', home, '--no-extensions', '--no-skills', '--no-rules', '--no-session', '--no-lsp', '--no-judge', '--no-spotlight', '--max-time', '35', '-e', ext, '--model', 'openai-codex/gpt-5', '--api-key', token, '-p', 'Reply with one word.'], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const [code] = await once(child, 'close');
    return { code, output };
  }
  try {
    let ready = false;
    for (let i = 0; i < 200 && proxy.exitCode === null; i++) {
      try {
        const status = await new Promise((resolve, reject) => {
          const req = http.get('http://127.0.0.1:' + headroomPort + '/livez', res => { res.resume(); resolve(res.statusCode); });
          req.on('error', reject);
        });
        if (status === 200) { ready = true; break; }
      } catch {}
      await delay(100);
    }
    if (!ready) throw new Error('Headroom failed to start: ' + errors);
    const primary = await run();
    const primaryRequests = requests.splice(0);
    const primaryProxyPosts = proxyPosts; proxyPosts = 0;
    rejectCodex = true;
    const fallback = await run();
    const fallbackRequests = requests.splice(0);
    const fallbackProxyPosts = proxyPosts; proxyPosts = 0;
    const closed = once(proxy, 'close');
    proxy.kill('SIGTERM');
    await closed;
    const stopped = await run();
    process.stdout.write(JSON.stringify({ primary, primaryRequests, primaryProxyPosts, fallback, fallbackRequests, fallbackProxyPosts, stopped, stoppedRequests: requests, stoppedProxyPosts: proxyPosts, token }));
  } finally {
    if (proxy.exitCode === null && proxy.signalCode === null) { const closed = once(proxy, 'close'); proxy.kill('SIGTERM'); await closed; }
    relay.closeAllConnections(); upstream.closeAllConnections();
    await Promise.all([new Promise(resolve => relay.close(resolve)), new Promise(resolve => upstream.close(resolve))]);
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
`);
    let child: FixtureChild | undefined;
    try {
      child = capture(spawn(bwrap!, [
        '--unshare-net', '--ro-bind', '/', '/', '--bind', home, home, '--proc', '/proc', '--dev', '/dev',
        '--chdir', home, '--', process.execPath, script, omp!, headroom!, home, process.execPath,
      ], {
        cwd: home, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: path.join(home, 'config'), XDG_CACHE_HOME: path.join(home, 'cache') },
      }));
      const result = JSON.parse(await readOutput(child, 'isolated OMP and Headroom', 120_000)) as {
        primary: { code: number; output: string }; fallback: { code: number; output: string }; stopped: { code: number; output: string };
        primaryRequests: Array<Record<string, unknown>>; fallbackRequests: Array<Record<string, unknown>>;
        stoppedRequests: Array<Record<string, unknown>>; primaryProxyPosts: number; fallbackProxyPosts: number; stoppedProxyPosts: number; token: string;
      };
      expect(result.primary.code, result.primary.output).toBe(0);
      expect(result.primary.output).toContain('FIXTURE_OK');
      expect(result.primaryProxyPosts).toBeGreaterThan(0);
      expect(result.primaryRequests).toContainEqual(expect.objectContaining({
        path: '/backend-api/codex/responses', original: 'https://chatgpt.com/backend-api/codex/responses',
        account: 'synthetic-account', auth: `Bearer ${result.token}`, store: false, stream: true,
      }));
      expect(result.fallback.code, `${result.fallback.output}\nRequests: ${JSON.stringify(result.fallbackRequests)}`).toBe(0);
      expect(result.fallback.output).toContain('FIXTURE_OK');
      expect(result.fallbackProxyPosts).toBeGreaterThanOrEqual(2);
      expect(result.fallbackRequests).toContainEqual(expect.objectContaining({ original: 'https://chatgpt.com/backend-api/codex/responses' }));
      expect(result.fallbackRequests).toContainEqual(expect.objectContaining({ path: '/v1/responses', auth: 'Bearer synthetic-openai-key', stream: true }));
      expect(result.stopped.code).not.toBe(0);
      expect(result.stoppedProxyPosts).toBeGreaterThan(0);
      expect(result.stoppedRequests).toEqual([]);
    } finally {
      if (child) await stop(child);
      rmSync(home, { recursive: true, force: true });
    }
  },
  135_000,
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

// Real OMP + real Tersio extension. The gate is the only path that can reach the mock, and the
// original endpoint is trapped: a direct attempt is recorded instead of hidden.
test.skipIf(!bwrap || !headroom || !omp || process.platform !== 'linux')(
  'OMP session gateway routes Codex and discovery through real Headroom, keeps one child, and warns that fallbacks bypass it',
  async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-omp-session-gateway-'));
    const script = path.join(home, 'fixture.cjs');
    const ompEntry = fileURLToPath(new URL('../../extensions/headroom/omp.ts', import.meta.url));
    writeFileSync(path.join(home, 'sitecustomize.py'), String.raw`
import os
import httpx

original_send = httpx.AsyncClient.send

async def send(self, request, *args, **kwargs):
    if request.url.host in ("chatgpt.com", "api.anthropic.com"):
        if request.url.host == "chatgpt.com":
            request.headers["x-fixture-original-url"] = str(request.url)
        request.url = httpx.URL("http://127.0.0.1:" + os.environ["FIXTURE_UPSTREAM_PORT"] + request.url.raw_path.decode())
    return await original_send(self, request, *args, **kwargs)

httpx.AsyncClient.send = send
`);
    writeFileSync(script, String.raw`
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const [omp, headroom, extension, home, nodeBin] = process.argv.slice(2);
const token = 'synthetic.' + Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'synthetic-account' } })).toString('base64url') + '.signature';
const requests = [];
const original = [];
const gatewayChildren = [];
let rejectPrimary = false;
let activeOmp = 0;
const events = text => [
  { type: 'response.created', response: { id: 'r1' } },
  { type: 'response.output_item.added', output_index: 0, item: { id: 'm1', type: 'message', role: 'assistant', content: [] } },
  { type: 'response.content_part.added', item_id: 'm1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } },
  { type: 'response.output_text.delta', item_id: 'm1', output_index: 0, content_index: 0, delta: text },
  { type: 'response.output_item.done', output_index: 0, item: { id: 'm1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } },
  { type: 'response.completed', response: { id: 'r1', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('');
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    const marker = req.headers['x-fixture-original-url'];
    const record = {
      method: req.method, path: req.url, marker: marker || null,
      account: req.headers['chatgpt-account-id'] || null, auth: req.headers.authorization || null,
    };
    if (req.method === 'POST') {
      let payload = {};
      try { payload = JSON.parse(body); } catch {}
      record.store = payload.store;
      record.stream = payload.stream;
    }
    requests.push(record);
    if (req.method === 'HEAD') {
      res.writeHead(200).end();
      return;
    }
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-5', object: 'model' }], models: [{ id: 'gpt-5' }] }));
      return;
    }
    if (rejectPrimary && (marker || req.url.startsWith('/codex/'))) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'fixture rejection', type: 'authentication_error', code: 'invalid_api_key' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(events(marker || req.url.startsWith('/codex/') ? 'FIXTURE_OK' : 'FIXTURE_FALLBACK'));
  });
});
// The canary endpoint no model references: any request here means a stray route bypassed its provider.
const originalServer = http.createServer((req, res) => {
  original.push({ method: req.method, path: req.url });
  req.resume();
  res.writeHead(404).end();
});
originalServer.on('upgrade', (req, socket) => {
  socket.on('error', () => {});
  original.push({ method: req.method, path: req.url, upgrade: true });
  socket.destroy();
});
function descendants(pid, found) {
  let tasks = [];
  try { tasks = fs.readdirSync('/proc/' + pid + '/task'); } catch { return found; }
  for (const task of tasks) {
    let children = [];
    try { children = fs.readFileSync('/proc/' + pid + '/task/' + task + '/children', 'utf8').trim().split(/\s+/).filter(Boolean); } catch {}
    for (const child of children) {
      const id = Number(child);
      if (!id || found.has(id)) continue;
      found.add(id);
      descendants(id, found);
    }
  }
  return found;
}
(async () => {
  await new Promise((resolve, reject) => { mock.once('error', reject); mock.listen(0, '127.0.0.1', resolve); });
  const mockPort = mock.address().port;
  await new Promise(resolve => { originalServer.listen(0, '127.0.0.1', resolve); });
  const originalPort = originalServer.address().port;
  const agent = path.join(home, 'agent');
  fs.mkdirSync(agent, { recursive: true });
  fs.mkdirSync(path.join(home, 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(home, '.tersio'), { recursive: true });
  fs.writeFileSync(path.join(home, '.tersio', 'settings.json'), JSON.stringify({ hosts: { omp: { headroomDefault: 'on' } } }));
  fs.writeFileSync(path.join(agent, 'models.yml'), 'providers:\n  openai-codex:\n    api: openai-codex-responses\n    apiKey: synthetic\n    baseUrl: http://127.0.0.1:' + mockPort + '/codex/v1\n    models:\n      - id: gpt-5.6-terra\n        contextWindow: 128000\n        maxTokens: 1024\n  fixtureopenai:\n    api: openai-responses\n    apiKey: FIXTURE_OPENAI_KEY\n    baseUrl: http://127.0.0.1:' + mockPort + '/fallback/v1\n    models:\n      - id: fixture-model\n        contextWindow: 32768\n        maxTokens: 1024\n');
  const directConfig = 'modelRoles:\n  default: openai-codex/gpt-5.6-terra\n';
  const fallbackConfig = directConfig + 'retry:\n  enabled: true\n  modelFallback: true\n  fallbackOn: any\n  fallbackRevertPolicy: never\n  maxRetries: 1\n  baseDelayMs: 1\n  fallbackChains:\n    openai-codex/gpt-5.6-terra:\n      - fixtureopenai/fixture-model\n';
  fs.writeFileSync(path.join(agent, 'config.yml'), directConfig);
  const env = {
    PATH: [path.dirname(omp), path.dirname(headroom), path.dirname(nodeBin), '/usr/bin', '/bin'].join(':'),
    HOME: home, TMPDIR: path.join(home, 'tmp'), XDG_CONFIG_HOME: path.join(home, 'config'), XDG_CACHE_HOME: path.join(home, 'cache'), XDG_DATA_HOME: path.join(home, 'data'),
    PI_CODING_AGENT_DIR: agent, TERSIO_HOME: path.join(home, '.tersio'), TERSIO_HEADROOM_BIN: headroom,
    PYTHONPATH: home, PYTHONDONTWRITEBYTECODE: '1', NO_PROXY: '*', no_proxy: '*', DO_NOT_TRACK: '1',
    HEADROOM_TELEMETRY: 'off', HEADROOM_BEACON: 'off', HEADROOM_EAGER_PRELOAD_TIMEOUT_SECONDS: '0',
    LITELLM_LOCAL_MODEL_COST_MAP: 'True', TOKEN: token, OPENAI_API_KEY: token, FIXTURE_OPENAI_KEY: 'synthetic-openai-key',
    FIXTURE_UPSTREAM_PORT: String(mockPort),
  };
  function run() {
    return new Promise(resolve => {
      const child = spawn(omp, ['--cwd', home, '--no-extensions', '--no-skills', '--no-rules', '--no-session', '--no-lsp', '--no-judge', '--no-spotlight', '--max-time', '60', '-e', extension, '--model', 'openai-codex/gpt-5.6-terra', '--api-key', token, '-p', 'Reply with one word.'], {
        cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'],
      });
      activeOmp = child.pid || 0;
      let output = '';
      child.stdout.on('data', chunk => { output += chunk; });
      child.stderr.on('data', chunk => { output += chunk; });
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 90_000);
      once(child, 'close').then(([code, signal]) => { clearTimeout(timer); resolve({ code, signal, output }); });
    });
  }
  async function waitFor(predicate) {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !predicate()) await new Promise(resolve => setTimeout(resolve, 25));
  }
  const seen = new Set();
  const watcher = setInterval(() => {
    if (!activeOmp) return;
    let tcpTable = '';
    try { tcpTable = fs.readFileSync('/proc/net/tcp', 'utf8'); } catch {}
    for (const pid of descendants(activeOmp, new Set())) {
      if (seen.has(pid)) continue;
      let argv = '';
      try { argv = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').filter(Boolean).join(' '); } catch { continue; }
      const parts = argv.split(' ');
      const portIndex = parts.indexOf('--port');
      if (!parts.includes('proxy') || portIndex < 0) continue;
      seen.add(pid);
      const port = parts[portIndex + 1] || '';
      const hex = port ? Number(port).toString(16).toUpperCase().padStart(4, '0') : '';
      gatewayChildren.push({ pid, argv, port, listening: Boolean(hex) && tcpTable.includes(':' + hex + ' 00000000:0000 0A') });
    }
    for (const child of gatewayChildren) {
      const hex = child.port ? Number(child.port).toString(16).toUpperCase().padStart(4, '0') : '';
      if (!child.listening && hex) child.listening = tcpTable.includes(':' + hex + ' 00000000:0000 0A');
    }
  }, 25);
  try {
    const runA = await run();
    await waitFor(() => gatewayChildren.length >= 1);
    const afterA = requests.length;
    const childrenAfterA = new Set(gatewayChildren.map(gateway => gateway.pid)).size;
    rejectPrimary = true;
    fs.writeFileSync(path.join(agent, 'config.yml'), fallbackConfig);
    const runB = await run();
    await waitFor(() => gatewayChildren.length >= 2);
    let logs = '';
    try {
      const dir = path.join(home, '.omp', 'logs');
      for (const name of fs.readdirSync(dir)) logs += fs.readFileSync(path.join(dir, name), 'utf8') + '\n';
    } catch {}
    process.stdout.write(JSON.stringify({ runA, runB, requests, original, afterA, childrenAfterA, gatewayChildren, logs, token }));
  } finally {
    clearInterval(watcher);
    mock.closeAllConnections();
    originalServer.closeAllConnections();
    await Promise.all([
      new Promise(resolve => mock.close(resolve)),
      new Promise(resolve => originalServer.close(resolve)),
    ]);
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
`);
    let child: FixtureChild | undefined;
    try {
      child = capture(spawn(bwrap!, [
        '--unshare-net', '--ro-bind', '/', '/', '--bind', home, home,
        '--proc', '/proc', '--dev', '/dev',
        '--chdir', home, '--', process.execPath, script, omp!, headroom!, ompEntry, home, process.execPath,
      ], {
        cwd: home, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: path.join(home, 'config'), XDG_CACHE_HOME: path.join(home, 'cache') },
      }));
      const result = JSON.parse(await readOutput(child, 'isolated OMP session gateway', 150_000)) as {
        runA: { code: number; output: string }; runB: { code: number; output: string };
        requests: Array<{ method: string; path: string; marker: string | null; account: string | null; auth: string | null; store?: boolean; stream?: boolean }>;
        afterA: number; childrenAfterA: number;
        gatewayChildren: Array<{ pid: number; argv: string; port: string; listening: boolean }>;
        original: Array<{ method: string; path: string; upgrade?: boolean }>; logs: string; token: string;
      };
      // Nothing references the old endpoint any more: any entry there is a stray route.
      expect(result.original, JSON.stringify({
        runA: result.runA.output, runB: result.runB.output, gatewayChildren: result.gatewayChildren,
      })).toEqual([]);
      expect(result.runA.code, result.runA.output).toBe(0);
      expect(result.runA.output).toContain('FIXTURE_OK');
      expect(result.runA.output).not.toContain('gateway unavailable');
      expect(result.runA.output).not.toContain('continues uncompressed');
      const runARequests = result.requests.slice(0, result.afterA);
      expect(runARequests).toContainEqual(expect.objectContaining({
        method: 'POST', path: '/codex/v1/codex/responses',
        account: 'synthetic-account', auth: `Bearer ${result.token}`, store: false, stream: true,
      }));
      expect(runARequests.some(request => request.method === 'GET' && request.path.startsWith('/codex/'))).toBe(true);
      // The Codex credential never reaches the fallback provider's server.
      expect(runARequests.filter(request => request.path.startsWith('/fallback/'))).toEqual([]);
      // One gate child per OMP process: session_start must requalify the live gateway, not spawn another.
      expect(result.childrenAfterA).toBe(1);
      expect(result.gatewayChildren.every(gateway => gateway.argv.includes('--port') && gateway.port)).toBe(true);
      expect(new Set(result.gatewayChildren.map(gateway => gateway.port)).size).toBe(2);
      expect(result.gatewayChildren.some(gateway => gateway.listening)).toBe(true);
      expect(result.runB.code, result.runB.output).toBe(0);
      expect(result.runB.output).toContain('FIXTURE_FALLBACK');
      // The fallback is not covered; the warning must say so instead of implying protection.
      expect(`${result.runB.output}\n${result.logs}`, 'fallback warning missing').toContain('bypass');
      expect(result.requests.slice(result.afterA)).toContainEqual(expect.objectContaining({
        method: 'POST', path: '/fallback/v1/responses', auth: 'Bearer synthetic-openai-key',
      }));
    } finally {
      if (child) await stop(child);
      rmSync(home, { recursive: true, force: true });
    }
  },
  180_000,
);
