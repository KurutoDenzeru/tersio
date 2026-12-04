import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const bwrap = process.env.TERSIO_TEST_BWRAP_BIN;
const omp = process.env.TERSIO_TEST_OMP_BIN;
const entry = fileURLToPath(new URL('../../extensions/headroom/omp.ts', import.meta.url));

interface GateRequest {
  kind: 'http' | 'upgrade';
  method: string;
  url: string;
  account?: string;
  auth?: string;
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    /* already gone */
  }
}

/**
 * The settings default starts the gateway at session start. Discovery before that point can reach
 * the original endpoint, but inference must go through the gate and websocket prewarm stays disabled.
 */
const fixture = String.raw`
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const [omp, entry, home] = process.argv.slice(2);
const original = [];
let gateRequests = 0;
const token = 'synthetic.' + Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'synthetic-account' } })).toString('base64url') + '.signature';
const events = [
  { type: 'response.created', response: { id: 'r1' } },
  { type: 'response.output_item.added', output_index: 0, item: { id: 'm1', type: 'message', role: 'assistant', content: [] } },
  { type: 'response.content_part.added', item_id: 'm1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } },
  { type: 'response.output_text.delta', item_id: 'm1', output_index: 0, content_index: 0, delta: 'FIXTURE_OK' },
  { type: 'response.output_item.done', output_index: 0, item: { id: 'm1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'FIXTURE_OK' }] } },
  { type: 'response.completed', response: { id: 'r1', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
];
const originalServer = http.createServer((req, res) => {
  original.push({ kind: 'http', method: req.method, url: req.url });
  req.resume();
  res.writeHead(404).end();
});
originalServer.on('upgrade', (req, socket) => {
  socket.on('error', () => {});
  original.push({ kind: 'upgrade', method: req.method, url: req.url });
  socket.destroy();
});
(async () => {
  originalServer.listen(0, '127.0.0.1');
  await once(originalServer, 'listening');
  const originalPort = originalServer.address().port;
  const gateLog = path.join(home, 'gate.log');
  const fake = path.join(home, 'headroom');
  const fakeScript = path.join(home, 'fake-headroom.cjs');
  fs.writeFileSync(fakeScript, ` + JSON.stringify(`
const http = require('node:http');
const fs = require('node:fs');
const args = process.argv.slice(2);
const at = args.indexOf('--uds');
const uds = at >= 0 ? args[at + 1] : null;
const portAt = args.indexOf('--port');
const port = portAt >= 0 ? Number(args[portAt + 1]) : 0;
const logFile = process.env.FIXTURE_GATE_LOG;
const events = [{"type":"response.created","response":{"id":"r1"}},{"type":"response.output_item.added","output_index":0,"item":{"id":"m1","type":"message","role":"assistant","content":[]}},{"type":"response.content_part.added","item_id":"m1","output_index":0,"content_index":0,"part":{"type":"output_text","text":""}},{"type":"response.output_text.delta","item_id":"m1","output_index":0,"content_index":0,"delta":"FIXTURE_OK"},{"type":"response.output_item.done","output_index":0,"item":{"id":"m1","type":"message","role":"assistant","content":[{"type":"output_text","text":"FIXTURE_OK"}]}},{"type":"response.completed","response":{"id":"r1","status":"completed","output":[],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}];
const log = (entry) => fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n');
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    log({ kind: 'http', method: req.method, url: req.url, account: req.headers['chatgpt-account-id'], auth: req.headers.authorization });
    if (req.url === '/readyz') { res.writeHead(200).end('ok'); return; }
    if (req.url.startsWith('/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'gpt-5.6-terra', object: 'model' }] }));
      return;
    }
    if (req.method === 'POST' && req.url.startsWith('/v1/codex/responses')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(events.map((event) => 'data: ' + JSON.stringify(event) + '\\n\\n').join(''));
      return;
    }
    res.writeHead(404).end();
  });
});
server.on('clientError', (_error, socket) => socket.destroy());
server.on('upgrade', (req, socket) => {
  socket.on('error', () => {});
  log({ kind: 'upgrade', method: req.method, url: req.url });
  socket.destroy();
});
if (uds) server.listen(uds); else server.listen(port, '127.0.0.1');
`) + `);
  fs.writeFileSync(fake, '#!/bin/sh\\nexec node "' + fakeScript + '" "$@"\\n', { mode: 0o755 });
  const agent = path.join(home, 'agent');
  fs.mkdirSync(agent, { recursive: true });
  fs.mkdirSync(path.join(home, '.tersio'), { recursive: true });
  fs.writeFileSync(path.join(home, '.tersio', 'settings.json'), JSON.stringify({ hosts: { omp: { headroomDefault: 'on' } } }));
  fs.writeFileSync(path.join(agent, 'config.yml'), 'modelRoles:\\n  default: openai-codex/gpt-5.6-terra\\n');
  fs.writeFileSync(path.join(agent, 'models.yml'), 'providers:\\n  openai-codex:\\n    api: openai-codex-responses\\n    apiKey: synthetic\\n    baseUrl: http://127.0.0.1:' + originalPort + '/v1\\n    models:\\n      - id: gpt-5.6-terra\\n        contextWindow: 128000\\n        maxTokens: 1024\\n');
  const env = {
    PATH: [path.dirname(omp), path.dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_DATA_HOME: path.join(home, '.local/share'),
    PI_CODING_AGENT_DIR: agent,
    TERSIO_HOME: path.join(home, '.tersio'),
    TMPDIR: home,
    TMP: home,
    TERSIO_HEADROOM_BIN: fake,
    FIXTURE_GATE_LOG: gateLog,
  };
  const child = spawn(omp, ['--no-lsp', '--no-skills', '--no-rules', '--no-context-files', '--no-session', '--no-title', '--no-extensions', '-e', entry, '--model', 'openai-codex/gpt-5.6-terra', '--api-key', token, '--max-time', '30', '-p', 'Reply with one word.'], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const [code] = await once(child, 'close');
  const gate = fs.existsSync(gateLog)
    ? fs.readFileSync(gateLog, 'utf8').trim().split('\\n').filter(Boolean).map((line) => JSON.parse(line))
    : [];
  originalServer.closeAllConnections();
  await new Promise((resolve) => originalServer.close(resolve));
  process.stdout.write(JSON.stringify({ code, output: output.slice(-2000), original, gate }));
})().catch((error) => { console.error(error); process.exitCode = 1; });
`;

test.skipIf(!bwrap || !omp || process.platform !== 'linux')(
  'the OMP settings default allows early discovery but sends inference to the gate without prewarming the original endpoint',
  async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-omp-gateway-'));
    const script = path.join(home, 'fixture.cjs');
    writeFileSync(script, fixture);
    let child: ChildProcess | undefined;
    try {
      child = spawn(
        bwrap!,
        [
          '--unshare-net',
          '--ro-bind',
          '/',
          '/',
          '--bind',
          home,
          home,
          '--proc',
          '/proc',
          '--dev',
          '/dev',
          '--chdir',
          home,
          '--',
          process.execPath,
          script,
          omp!,
          entry,
          home,
        ],
        { cwd: home, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin', HOME: home } },
      );
      let output = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        output += chunk;
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        output += chunk;
      });
      const closed = new Promise<{ code: number | null }>((resolve) => child!.once('close', (code) => resolve({ code })));
      const timeout = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error(`OMP gateway fixture timed out: ${output}`)), 40_000).unref();
      });
      const { code } = await Promise.race([closed, timeout]);
      expect(code, output).toBe(0);
      const result = JSON.parse(output.slice(output.indexOf('{"code"'))) as {
        code: number;
        output: string;
        original: GateRequest[];
        gate: GateRequest[];
      };
      expect(result.output).toContain('FIXTURE_OK');
      expect(result.gate).toContainEqual(expect.objectContaining({ kind: 'http', method: 'POST', url: '/v1/codex/responses' }));
      expect(result.original).toContainEqual(expect.objectContaining({ kind: 'http', method: 'GET', url: expect.stringMatching(/\/models(?:\?|$)/) }));
      expect(result.original.filter((request) => request.method === 'POST' || request.kind === 'upgrade')).toEqual([]);
      expect(result.gate.filter((request) => request.kind === 'upgrade')).toEqual([]);
    } finally {
      if (child) {
        signalGroup(child, 'SIGKILL');
        if (child.exitCode === null) await once(child, 'close').catch(() => { });
      }
      rmSync(home, { recursive: true, force: true });
    }
  },
  45_000,
);
