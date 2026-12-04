import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const bwrap = process.env.TERSIO_TEST_BWRAP_BIN;
const omp = process.env.TERSIO_TEST_OMP_BIN;
const headroom = process.env.TERSIO_TEST_HEADROOM_BIN;
const extension = fileURLToPath(new URL('../../extensions/headroom/omp.ts', import.meta.url));

// All processes, including the mock Headroom child and upstreams, run in a private network
// namespace. OMP receives only fixture credentials.
const fixture = String.raw`
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const [omp, extension, home, scenario, node, realHeadroom] = process.argv.slice(2);
const gateLog = path.join(home, 'gate.jsonl');
const bin = path.join(home, 'headroom');
const gateScript = path.join(home, 'headroom.cjs');
fs.writeFileSync(gateScript, ` + JSON.stringify(String.raw`
const http = require('node:http');
const fs = require('node:fs');
const args = process.argv.slice(2);
const socketIndex = args.indexOf('--uds');
const portIndex = args.indexOf('--port');
const log = (entry) => fs.appendFileSync(process.env.FIXTURE_GATE_LOG, JSON.stringify(entry) + '\n');
const server = http.createServer((req, res) => {
  if (req.url === '/readyz') { req.resume(); res.writeHead(200).end('ok'); return; }
  const base = req.headers['x-headroom-base-url'];
  const original = req.headers['x-headroom-original-path'];
  log({ pid: process.pid, method: req.method, url: req.url, base, original, auth: req.headers.authorization, apiKey: req.headers['x-api-key'], googleKey: req.headers['x-goog-api-key'] });
  if (typeof base !== 'string') { req.resume(); res.writeHead(400).end('missing upstream'); return; }
  const generation = /^\/api\/v1\/generation\?id=[^&]+$/.test(req.url);
  if (!generation &&
      !/^\/(?:api\/)?v1\/(?:chat\/completions|responses|messages)(?:\?|$)/.test(req.url) &&
      !/^\/v1beta\/models\/[^/]+:streamGenerateContent(?:\?|$)/.test(req.url)) {
    req.resume(); res.writeHead(404).end('not a dedicated Headroom route'); return;
  }
  const destination = new URL(base.replace(/\/$/, '') + (typeof original === 'string' ? original : req.url));
  if (destination.hostname !== '127.0.0.2') { req.resume(); res.writeHead(403).end('not fixture upstream'); return; }
  const headers = { ...req.headers, host: destination.host };
  delete headers['x-headroom-base-url'];
  delete headers['x-headroom-original-path'];
  const upstream = http.request(destination, { method: req.method, headers }, reply => {
    res.writeHead(reply.statusCode, reply.headers);
    reply.pipe(res);
  });
  upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  req.pipe(upstream);
});
server.on('upgrade', (req, socket) => {
  log({ kind: 'upgrade', method: req.method, url: req.url, auth: req.headers.authorization });
  socket.destroy();
});
if (socketIndex >= 0) server.listen(args[socketIndex + 1]);
else if (portIndex >= 0) server.listen(Number(args[portIndex + 1]), '127.0.0.1');
else process.exit(2);
`) + String.raw`);
fs.writeFileSync(bin, '#!/bin/sh\nexec ' + JSON.stringify(node) + ' ' + JSON.stringify(gateScript) + ' "$@"\n', { mode: 0o755 });
const requests = [];
let openrouterAttempts = 0;
const foreignRequests = [];
const upgrades = [];
const { promise: secondReady, resolve: secondArrived } = Promise.withResolvers();
const { promise: secondRelease, resolve: releaseSecond } = Promise.withResolvers();
const upstream = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, apiKey: req.headers['x-api-key'], googleKey: req.headers['x-goog-api-key'], body });
  if (req.url === '/api/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'fixture/flint-v1.1:free', name: 'Fixture Flint', context_length: 32768, architecture: { modality: 'text->text', input_modalities: ['text'], output_modalities: ['text'] }, pricing: { prompt: '0', completion: '0' }, top_provider: { max_completion_tokens: 1024 }, supported_parameters: ['tools'] }] }));
    return;
  }
  if (req.url.startsWith('/api/v1/generation')) {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: { id: 'gen-fixture', model: 'fixture/flint-v1.1:free', total_cost: 0 } }));
    return;
  }
  if (req.method !== 'POST') { res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[]}'); return; }
  if (scenario === 'concurrent' && req.url.startsWith('/beta/')) {
    secondArrived();
    await secondRelease;
  }
  if (req.url.startsWith('/anthropic/')) {
    const events = [
      { type: 'message_start', message: { id: 'fixture', type: 'message', role: 'assistant', model: 'model-anthropic', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ANTHROPIC_FIXTURE_OK' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(events.map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join(''));
    return;
  }
  if (req.url.startsWith('/google/')) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'GOOGLE_FIXTURE_OK' }] }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } }) + '\n\n');
    return;
  }
  if (req.url.startsWith('/openrouter/') || req.url.startsWith('/api/v1/')) {
    // One empty terminal stop makes OMP ask for the private generation record before retrying.
    if (scenario === 'openrouter' && ++openrouterAttempts === 1) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ type: 'response.created', response: { id: 'r1' } }) + '\n\n' +
        'data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'r1', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 } } }) + '\n\n');
      return;
    }
    const events = [
      { type: 'response.created', response: { id: 'r1' } },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'm1', type: 'message', role: 'assistant', content: [] } },
      { type: 'response.content_part.added', item_id: 'm1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } },
      { type: 'response.output_text.delta', item_id: 'm1', output_index: 0, content_index: 0, delta: 'OPENROUTER_FIXTURE_OK' },
      { type: 'response.output_item.done', output_index: 0, item: { id: 'm1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OPENROUTER_FIXTURE_OK' }] } },
      { type: 'response.completed', response: { id: 'r1', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
    return;
  }
  if (req.url.startsWith('/responses-fixture/')) {
    const events = [
      { type: 'response.created', response: { id: 'r1' } },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'm1', type: 'message', role: 'assistant', content: [] } },
      { type: 'response.content_part.added', item_id: 'm1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } },
      { type: 'response.output_text.delta', item_id: 'm1', output_index: 0, content_index: 0, delta: 'RESPONSES_FIXTURE_OK' },
      { type: 'response.output_item.done', output_index: 0, item: { id: 'm1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'RESPONSES_FIXTURE_OK' }] } },
      { type: 'response.completed', response: { id: 'r1', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
    return;
  }
  const model = req.url.startsWith('/alpha/') ? 'model-alpha' : 'model-beta';
  const text = model === 'model-alpha' ? 'ALPHA_FIXTURE_OK' : 'BETA_FIXTURE_OK';
  const chunks = [
    { id: 'fixture', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
    { id: 'fixture', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(chunks.map(chunk => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') + 'data: [DONE]\n\n');
});
upstream.on('upgrade', (req, socket) => {
  upgrades.push({ method: req.method, url: req.url, auth: req.headers.authorization });
  socket.destroy();
});
const foreign = http.createServer((req, res) => {
  foreignRequests.push({ method: req.method, url: req.url, auth: req.headers.authorization });
  req.resume();
  // Deliberately impersonate the old router's health endpoint.
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ router: 'tersio-headroom-router', providers: ['fixturealpha', 'fixturebeta'] }));
});
function listen(server, host, port = 0) {
  server.listen(port, host);
  return once(server, 'listening').then(() => server.address().port);
}
function start(model, env) {
  const child = spawn(omp, ['--no-lsp', '--no-skills', '--no-rules', '--no-context-files', '--no-session', '--no-title', '--no-prewalk', '--no-judge', '--no-spotlight', '--no-extensions', '--extension', extension, '--model', model, '--max-time', '25', '--print', 'Reply with one word.'], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const closed = once(child, 'close').then(([code]) => ({ code, output }));
  return { child, closed };
}
(async () => {
  const upstreamPort = await listen(upstream, '127.0.0.2');
  const foreignPort = scenario === 'collision' ? await listen(foreign, '127.0.0.1') : 0;
  const agents = [path.join(home, 'agent-alpha'), path.join(home, 'agent-beta')];
  for (const agent of agents) fs.mkdirSync(agent, { recursive: true });
  const tersio = path.join(home, '.tersio');
  fs.mkdirSync(tersio, { recursive: true });
  const settings = JSON.stringify({ hosts: { omp: { headroomDefault: 'on' } } });
  const models = 'providers:\n  fixturealpha:\n    api: openai-completions\n    apiKey: FIXTURE_ALPHA_KEY\n    baseUrl: http://127.0.0.2:' + upstreamPort + '/alpha/v1\n    models:\n      - id: model-alpha\n        contextWindow: 32768\n        maxTokens: 1024\n  fixturebeta:\n    api: openai-completions\n    apiKey: FIXTURE_BETA_KEY\n    baseUrl: http://127.0.0.2:' + upstreamPort + '/beta/v1\n    models:\n      - id: model-beta\n        contextWindow: 32768\n        maxTokens: 1024\n';
  const allModels = models + '  fixtureanthropic:\n    api: anthropic-messages\n    apiKey: FIXTURE_ANTHROPIC_KEY\n    baseUrl: http://127.0.0.2:' + upstreamPort + '/anthropic\n    models:\n      - id: model-anthropic\n        contextWindow: 32768\n        maxTokens: 1024\n  fixturegoogle:\n    api: google-generative-ai\n    apiKey: FIXTURE_GOOGLE_KEY\n    baseUrl: http://127.0.0.2:' + upstreamPort + '/google/v1beta\n    models:\n      - id: model-google\n        contextWindow: 32768\n        maxTokens: 1024\n';
  // Native OpenRouter inherits OMP's built-in provider entry; overriding only baseUrl keeps the
  // openrouter api and its catalog resolver. models.yml cannot declare that api itself.
  const openrouterModels = 'providers:\n  openrouter:\n    baseUrl: http://127.0.0.2:' + upstreamPort + '/api/v1\n    apiKey: OPENROUTER_API_KEY\n';
  const configuredModels = scenario === 'openrouter' ? openrouterModels : scenario === 'websocket' ? allModels + '  openai:\n    api: openai-responses\n    apiKey: FIXTURE_RESPONSES_KEY\n    baseUrl: http://127.0.0.2:' + upstreamPort + '/responses-fixture/v1\n    models:\n      - id: gpt-5.2\n        preferWebsockets: true\n        contextWindow: 32768\n        maxTokens: 1024\n' : allModels;
  for (const agent of agents) fs.writeFileSync(path.join(agent, 'models.yml'), configuredModels);
  fs.writeFileSync(path.join(tersio, 'settings.json'), settings);
  const config = 'providers:\n  openaiResponsesWebsockets: true\n';
  // Every chat role and fallback is pinned to the synthetic free model, so no auxiliary role can
  // reach another provider. Model-kind roles are left unassigned with empty chains.
  const roles = ['default', 'smol', 'slow', 'vision', 'plan', 'commit', 'tiny', 'memory', 'task', 'advisor', 'widget', 'judge'];
  const openrouterConfig = 'modelRoles:\n' + roles.map(role => '  ' + role + ': openrouter/fixture/flint-v1.1:free\n').join('') +
    'enabledModels:\n  - openrouter/fixture/flint-v1.1:free\nretry:\n  fallbackChains:\n' +
    ['default', 'tiny', 'memory', 'task', 'judge', 'web', 'image', 'speech', 'dictation'].map(role => '    ' + role + ': []\n').join('') +
    'advisor:\n  enabled: false\n';
  if (scenario === 'websocket') fs.writeFileSync(path.join(agents[0], 'config.yml'), config);
  if (scenario === 'openrouter') fs.writeFileSync(path.join(agents[0], 'config.yml'), openrouterConfig);
  const env = { PATH: [path.dirname(omp), path.dirname(node), '/usr/bin', '/bin'].join(':'), HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(home, '.cache'), XDG_DATA_HOME: path.join(home, '.local/share'), TERSIO_HOME: tersio, TMPDIR: home, TMP: home, TERSIO_HEADROOM_BIN: bin, FIXTURE_GATE_LOG: gateLog, FIXTURE_ALPHA_KEY: 'fixture-alpha-secret', FIXTURE_BETA_KEY: 'fixture-beta-secret', FIXTURE_ANTHROPIC_KEY: 'fixture-anthropic-secret', FIXTURE_GOOGLE_KEY: 'fixture-google-secret', DO_NOT_TRACK: '1' };
  env.FIXTURE_RESPONSES_KEY = 'fixture-responses-secret';
  env.OPENROUTER_API_KEY = 'fixture-openrouter-secret';
  if (scenario === 'real') {
    env.TERSIO_HEADROOM_BIN = realHeadroom;
    env.PYTHONPATH = home;
    env.PYTHONDONTWRITEBYTECODE = '1';
    env.NO_PROXY = '*';
    env.no_proxy = '*';
    env.HEADROOM_ALLOWED_BASE_URLS = 'http://127.0.0.2:' + upstreamPort;
    env.FIXTURE_ROUTE_LOG = path.join(home, 'real-route.jsonl');
  }
  if (foreignPort) env.TERSIO_HEADROOM_ROUTER_PORT = String(foreignPort);
  const selectedModel = scenario === 'openrouter' ? 'openrouter/fixture/flint-v1.1:free' : scenario === 'websocket' ? 'openai/gpt-5.2' : scenario === 'anthropic' ? 'fixtureanthropic/model-anthropic' : scenario === 'google' ? 'fixturegoogle/model-google' : 'fixturealpha/model-alpha';
  const alpha = start(selectedModel, { ...env, PI_CODING_AGENT_DIR: agents[0] });
  let results;
  if (scenario === 'concurrent') {
    const beta = start('fixturebeta/model-beta', { ...env, PI_CODING_AGENT_DIR: agents[1] });
    await secondReady;
    const first = await alpha.closed;
    releaseSecond();
    results = [first, await beta.closed];
  } else {
    results = [await alpha.closed];
  }
  const gate = fs.existsSync(gateLog) ? fs.readFileSync(gateLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const realLog = scenario === 'real' && fs.existsSync(env.FIXTURE_ROUTE_LOG)
    ? fs.readFileSync(env.FIXTURE_ROUTE_LOG, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    : [];
  const unchanged = agents.every(agent => fs.readFileSync(path.join(agent, 'models.yml'), 'utf8') === configuredModels) &&
    fs.readFileSync(path.join(tersio, 'settings.json'), 'utf8') === settings &&
    !fs.existsSync(path.join(tersio, 'headroom-omp-routes.json')) &&
    (scenario !== 'websocket' || fs.readFileSync(path.join(agents[0], 'config.yml'), 'utf8') === config) &&
    (scenario !== 'openrouter' || fs.readFileSync(path.join(agents[0], 'config.yml'), 'utf8') === openrouterConfig);
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
  if (foreignPort) { foreign.closeAllConnections(); await new Promise(resolve => foreign.close(resolve)); }
  process.stdout.write(JSON.stringify({ results, requests, upgrades, foreignRequests, gate, realLog, unchanged, upstreamPort }));
})().catch(error => { console.error(error); process.exitCode = 1; });
`;

interface RequestRecord {
  method: string;
  url: string;
  auth?: string;
  body?: string;
  apiKey?: string;
  googleKey?: string;
  kind?: string;
  base?: string;
  original?: string;
  pid?: number;
}
interface FixtureResult {
  results: Array<{ code: number; output: string }>;
  requests: RequestRecord[];
  upgrades: RequestRecord[];
  foreignRequests: RequestRecord[];
  gate: RequestRecord[];
  realLog: Array<{ path: string; status: number; compressionFailed?: string }>;
  unchanged: boolean;
  upstreamPort: number;
}

async function runFixture(scenario: string): Promise<FixtureResult> {
  const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-multi-'));
  const script = path.join(home, 'fixture.cjs');
  writeFileSync(script, fixture);
  if (scenario === 'real') {
    // Observe the actual dedicated handler without altering its requests or responses.
    writeFileSync(path.join(home, 'sitecustomize.py'), String.raw`
import json
import os
from headroom.proxy.handlers.openai import OpenAIHandlerMixin
original_handler = OpenAIHandlerMixin.handle_openai_chat
async def observed_handler(self, request):
    response = await original_handler(self, request)
    with open(os.environ["FIXTURE_ROUTE_LOG"], "a") as log:
        log.write(json.dumps({"path": request.url.path, "status": response.status_code,
                              "compressionFailed": response.headers.get("x-headroom-compression-failed")}) + "\n")
    return response
OpenAIHandlerMixin.handle_openai_chat = observed_handler
`);
  }
  let child: ChildProcess | undefined;
  try {
    child = spawn(bwrap!, [
      '--unshare-net', '--ro-bind', '/', '/', '--bind', home, home, '--proc', '/proc', '--dev', '/dev',
      '--chdir', home, '--', process.execPath, script, omp!, extension, home, scenario, process.execPath, headroom ?? '',
    ], { cwd: home, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin', HOME: home } });
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', chunk => { stdout += chunk; });
    child.stderr!.on('data', chunk => { stderr += chunk; });
    const closed = once(child, 'close') as Promise<[number | null]>;
    // A real subprocess needs a wall-clock watchdog; fake timers cannot stop a hung OMP process.
    const { promise: timeout, reject } = Promise.withResolvers<never>();
    setTimeout(() => reject(new Error(`OMP fixture timed out: ${stderr}\n${stdout}`)), scenario === 'real' ? 100_000 : 35_000).unref();
    const [code] = await Promise.race([closed, timeout]);
    expect(code, stderr).toBe(0);
    return JSON.parse(stdout) as FixtureResult;
  } finally {
    if (child?.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* process group has exited */ }
      if (child.exitCode === null && child.signalCode === null) await once(child, 'close').catch(() => { });
    }
    rmSync(home, { recursive: true, force: true });
  }
}

const isolatedTest = test.skipIf(!bwrap || !omp || process.platform !== 'linux');

test.skipIf(!bwrap || !omp || !headroom || process.platform !== 'linux')(
  'real Headroom reaches its dedicated OpenAI handler with a synthetic upstream',
  async () => {
    const result = await runFixture('real');
    expect(result.results[0]!.code, result.results[0]!.output).toBe(0);
    expect(result.results[0]!.output).toContain('ALPHA_FIXTURE_OK');
    expect(result.requests).toContainEqual(expect.objectContaining({
      method: 'POST', url: '/alpha/v1/chat/completions', auth: 'Bearer fixture-alpha-secret',
    }));
    expect(result.realLog, JSON.stringify(result)).toContainEqual(expect.objectContaining({
      path: '/v1/chat/completions', status: 200, compressionFailed: null,
    }));
    expect(result.unchanged).toBe(true);
  },
  110_000,
);

isolatedTest('keeps opt-in Responses WebSockets on the private HTTP transport', async () => {
  const result = await runFixture('websocket');
  expect(result.results[0]!.code, result.results[0]!.output).toBe(0);
  expect(result.results[0]!.output).toContain('RESPONSES_FIXTURE_OK');
  expect(result.upgrades).toEqual([]);
  expect(result.gate.filter(request => request.kind === 'upgrade')).toEqual([]);
  const posts = result.requests.filter(request => request.method === 'POST');
  expect(posts.some(request => request.body?.includes('Reply with one word.')), JSON.stringify(result)).toBe(true);
  for (const request of posts) {
    expect(request).toMatchObject({ url: '/responses-fixture/v1/responses', auth: 'Bearer fixture-responses-secret' });
  }
  const forwarded = result.gate.filter(request => request.method === 'POST');
  expect(forwarded).toHaveLength(posts.length);
  for (const request of forwarded) {
    expect(request).toMatchObject({ url: '/v1/responses', original: '/responses-fixture/v1/responses', base: `http://127.0.0.2:${result.upstreamPort}`, auth: 'Bearer fixture-responses-secret' });
  }
  expect(result.unchanged).toBe(true);
}, 45_000);

isolatedTest('isolates concurrent provider sessions when one owner exits', async () => {
  const result = await runFixture('concurrent');
  expect(result.results[0]!.code, result.results[0]!.output).toBe(0);
  expect(result.results[1]!.code, result.results[1]!.output).toBe(0);
  expect(result.results[0]!.output).toContain('ALPHA_FIXTURE_OK');
  expect(result.results[1]!.output).toContain('BETA_FIXTURE_OK');
  expect(result.requests.filter(request => request.method === 'POST')).toEqual(expect.arrayContaining([
    expect.objectContaining({ url: '/alpha/v1/chat/completions', auth: 'Bearer fixture-alpha-secret' }),
    expect.objectContaining({ url: '/beta/v1/chat/completions', auth: 'Bearer fixture-beta-secret' }),
  ]));
  const posts = result.gate.filter(request => request.method === 'POST');
  expect(posts).toEqual(expect.arrayContaining([
    expect.objectContaining({ url: '/v1/chat/completions', original: '/alpha/v1/chat/completions', base: `http://127.0.0.2:${result.upstreamPort}`, auth: 'Bearer fixture-alpha-secret' }),
    expect.objectContaining({ url: '/v1/chat/completions', original: '/beta/v1/chat/completions', base: `http://127.0.0.2:${result.upstreamPort}`, auth: 'Bearer fixture-beta-secret' }),
  ]));
  expect(posts).toHaveLength(result.requests.filter(request => request.method === 'POST').length);
  for (const request of posts) {
    expect(request.url).toBe('/v1/chat/completions');
    expect(request.base).toBe(`http://127.0.0.2:${result.upstreamPort}`);
    expect([
      ['/alpha/v1/chat/completions', 'Bearer fixture-alpha-secret'],
      ['/beta/v1/chat/completions', 'Bearer fixture-beta-secret'],
    ]).toContainEqual([request.original, request.auth]);
  }
  expect(new Set(posts.map(request => request.pid)).size).toBe(2);
  expect(result.unchanged).toBe(true);
}, 45_000);

isolatedTest.each([
  ['anthropic', 'ANTHROPIC_FIXTURE_OK', '/anthropic/v1/messages', 'auth', 'Bearer fixture-anthropic-secret', '/anthropic'],
  ['google', 'GOOGLE_FIXTURE_OK', '/google/v1beta/models/model-google:streamGenerateContent', 'googleKey', 'fixture-google-secret', '/google'],
] as const)('routes %s protocol and credentials only to its intended upstream', async (scenario, text, requestPath, credential, token, basePath) => {
  const result = await runFixture(scenario);
  expect(result.results[0]!.code, result.results[0]!.output).toBe(0);
  expect(result.results[0]!.output).toContain(text);
  const posts = result.requests.filter(request => request.method === 'POST');
  expect(posts.some(request => request.body?.includes('Reply with one word.')), JSON.stringify(result)).toBe(true);
  for (const request of posts) {
    expect(request.url.split('?')[0]).toBe(requestPath);
    expect(request[credential]).toBe(token);
  }
  const forwarded = result.gate.filter(request => request.method === 'POST');
  expect(forwarded).toHaveLength(posts.length);
  for (const request of forwarded) {
    expect(request.url.split('?')[0]).toBe(requestPath.slice(basePath.length));
    expect(request.base).toBe(`http://127.0.0.2:${result.upstreamPort}${basePath}`);
    expect(request[credential]).toBe(token);
  }
  expect(result.unchanged).toBe(true);
}, 45_000);

isolatedTest('keeps the native OpenRouter transport on its own endpoint and credentials', async () => {
  const result = await runFixture('openrouter');
  expect(result.results[0]!.code, JSON.stringify(result)).toBe(0);
  expect(result.results[0]!.output).toContain('OPENROUTER_FIXTURE_OK');
  // Native OpenRouter dispatch uses the Responses wire under its /api/v1 root: inference must pass
  // through the dedicated Headroom route, and no request may reach another provider.
  const posts = result.requests.filter(request => request.method === 'POST');
  expect(posts.length).toBeGreaterThan(0);
  for (const request of posts) {
    expect(request.url).toBe('/api/v1/responses');
    expect(request.auth).toBe('Bearer fixture-openrouter-secret');
    expect(request.body).toContain('"model":"fixture/flint-v1.1:free"');
    expect(request.body).toContain('Reply with one word.');
  }
  expect(posts.some(request => request.body?.includes('"tools"'))).toBe(true);
  const discovery = result.requests.filter(request => request.method === 'GET' && request.url === '/api/v1/models');
  expect(discovery.length).toBeGreaterThan(0);
  for (const request of discovery) expect(request.auth).toBe('Bearer fixture-openrouter-secret');
  const forwarded = result.gate.filter(request => request.method === 'POST');
  expect(forwarded).toHaveLength(posts.length);
  for (const request of forwarded) {
    expect(request).toMatchObject({ url: '/v1/responses', original: '/api/v1/responses', base: `http://127.0.0.2:${result.upstreamPort}`, auth: 'Bearer fixture-openrouter-secret' });
  }
  const generations = result.requests.filter(request => request.method === 'GET' && request.url.startsWith('/api/v1/generation?id='));
  expect(generations.length).toBeGreaterThan(0);
  for (const request of generations) expect(request.auth).toBe('Bearer fixture-openrouter-secret');
  const gateGenerations = result.gate.filter(request => request.method === 'GET' && request.url.startsWith('/api/v1/generation?id='));
  expect(gateGenerations).toHaveLength(generations.length);
  for (const request of gateGenerations) {
    expect(request).toMatchObject({ base: `http://127.0.0.2:${result.upstreamPort}`, auth: 'Bearer fixture-openrouter-secret' });
    expect(request.original).toBeUndefined();
  }
  expect(result.foreignRequests).toEqual([]);
  expect(result.unchanged).toBe(true);
}, 45_000);

isolatedTest('does not send credentials to a foreign router impersonating its health response', async () => {
  const result = await runFixture('collision');
  expect(result.results[0]!.code, result.results[0]!.output).toBe(0);
  expect(result.results[0]!.output).toContain('ALPHA_FIXTURE_OK');
  expect(result.foreignRequests.filter(request => request.auth || request.apiKey || request.googleKey)).toEqual([]);
  const posts = result.requests.filter(request => request.method === 'POST');
  expect(posts.some(request => request.body?.includes('Reply with one word.')), JSON.stringify(result)).toBe(true);
  for (const request of posts) {
    expect(request).toMatchObject({ url: '/alpha/v1/chat/completions', auth: 'Bearer fixture-alpha-secret' });
  }
  const forwarded = result.gate.filter(request => request.method === 'POST');
  expect(forwarded).toHaveLength(posts.length);
  for (const request of forwarded) {
    expect(request).toMatchObject({ url: '/v1/chat/completions', original: '/alpha/v1/chat/completions', base: `http://127.0.0.2:${result.upstreamPort}`, auth: 'Bearer fixture-alpha-secret' });
  }
  // OMP discovery runs before the session override and can reach the original endpoints directly.
  for (const request of result.requests.filter(request => request.method === 'GET')) {
    const expected = request.url.startsWith('/alpha/') ? 'Bearer fixture-alpha-secret' : 'Bearer fixture-beta-secret';
    expect(request.url).toMatch(/^\/(alpha|beta)\//);
    expect(request.auth).toBe(expected);
  }
  expect(result.unchanged).toBe(true);
}, 45_000);
