import {type ChildProcess, spawn} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {expect, test, vi} from 'vitest';

import {resolveHostBinary, withResolvers} from '../../extensions/shared/utils.ts';
import {cliEnv, fakeExecutable} from '../helpers/env.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const installer = path.join(root, 'dist', 'tersio.js');

function bunRuntime(): string | undefined {
  return process.versions.bun
    ? process.execPath
    : (resolveHostBinary(process.platform === 'win32' ? 'bun.exe' : 'bun') ?? undefined);
}

// Source runs load tersio.ts under Bun, so a Node-only machine skips those cases instead of failing collection.
function sourceCli(): { runtime: string; entry: string } {
  const runtime = bunRuntime();
  if (!runtime) throw new Error('Bun is required for source dashboard repair tests');
  return { runtime, entry: path.join(root, 'tersio.ts') };
}

function serverEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...cliEnv(home),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    TERSIO_HOME: path.join(home, '.tersio'),
    TERSIO_USAGE_FILE: path.join(home, 'usage.jsonl'),
    TERSIO_SESSIONS_DIR: path.join(home, 'no-sessions'),
    TERSIO_RTK_DB: path.join(home, 'no-rtk.db'),
    TERSIO_USAGE_DB: path.join(home, 'no-usage.db'),
    TERSIO_AGENT_STATS_DB: path.join(home, 'no-agent-stats.db'),
    TERSIO_AGENT_SESSIONS_DB: path.join(home, 'no-agent-sessions.db'),
    TERSIO_OPENCODE_DIR: path.join(home, 'no-opencode-sessions'),
    TERSIO_OPENCODE_DB: path.join(home, 'no-opencode.db'),
    TERSIO_PRICES_FILE: path.join(home, 'no-prices.json'),
    TERSIO_PRICES_OVERRIDE_FILE: path.join(home, 'no-prices-override.json'),
    TERSIO_NO_WATCH: '1',
    TERSIO_WARM: '0',
  };
}

function repairFixture(home: string, exitCode = 0): { env: NodeJS.ProcessEnv; started: string; release: string } {
  const bin = path.join(home, 'bin');
  const script = path.join(home, 'fake-npm.cjs');
  const started = path.join(home, 'npm-started');
  const release = path.join(home, 'npm-release');
  writeFileSync(
    script,
    `const fs = require('node:fs');
const release = process.env.TERSIO_TEST_NPM_RELEASE;
const finish = () => {
  if (!fs.existsSync(release)) return;
  watcher.close();
  process.exit(${exitCode});
};
const watcher = fs.watch(require('node:path').dirname(release), finish);
fs.writeFileSync(process.env.TERSIO_TEST_NPM_STARTED, '');
finish();
`,
  );
  fakeExecutable(bin, 'npm', `exec "${process.execPath}" "${script}"`, `"${process.execPath}" "${script}"`);
  const codex = fakeExecutable(bin, 'codex', 'echo codex 0.0.0', 'echo codex 0.0.0');
  return {
    started,
    release,
    env: {
      ...serverEnv(home),
      PATH: bin,
      TERSIO_RUNTIME: 'node',
      TERSIO_TEST_NPM_STARTED: started,
      TERSIO_TEST_NPM_RELEASE: release,
      PI_CODING_AGENT: 'true',
      PI_CODING_AGENT_DIR: path.join(home, '.pi', 'agent'),
      PIG_HOME: path.join(home, '.pig'),
      PIG_CODING_AGENT_DIR: path.join(home, '.pig', 'agent'),
      PIG_USE_PI_DIRS: '0',
      DSH_HOME: path.join(home, '.dsh'),
      CODEX_HOME: path.join(home, '.codex'),
      CODEX_CLI_PATH: codex,
      TERSIO_TOKENFOLD_BIN: path.join(home, 'no-tokenfold'),
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      LOCALAPPDATA: path.join(home, 'localappdata'),
      APPDATA: path.join(home, 'appdata'),
    },
  };
}

// A real child process needs wall-clock watchdogs; fake timers cannot drive its startup or exit.
function startDashboard(
  home: string,
  env = serverEnv(home),
  source = false,
): Promise<{ child: ChildProcess; url: string }> {
  return new Promise((resolve, reject) => {
    const program = source ? sourceCli() : { runtime: process.execPath, entry: installer };
    let settled = false;
    let out = '';
    const done = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const child = spawn(program.runtime, [program.entry, 'dashboard', '--port', '0'], {
      cwd: root,
      env,
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done(() => reject(new Error(`dashboard server did not come up: ${out}`)));
    }, 15_000);
    const watch = (chunk: unknown): void => {
      out += String(chunk);
      const match = /\[ok\] Dashboard live → (http:\/\/\S+)/.exec(out);
      const url = match?.[1];
      if (url) done(() => resolve({ child, url }));
    };
    child.stdout?.on('data', watch);
    child.stderr?.on('data', watch);
    child.on('error', (error) => done(() => reject(error)));
  });
}

function stopDashboard(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, 5_000);
    child.on('exit', done);
    child.kill('SIGKILL');
  });
}

function closeBlocker(blocker: http.Server): Promise<void> {
  const { promise, resolve, reject } = withResolvers<void>();
  // A real server close cannot be bounded by fake timers.
  const timer = setTimeout(() => reject(new Error('Port release timed out')), 5_000);
  blocker.close((error) => {
    clearTimeout(timer);
    if (error) reject(error);
    else resolve();
  });
  return promise;
}

test('dashboard omits unavailable OMP add-ons and reports the active OpenCode config root', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-dashboard-invalid-profile-'));
  const configHome = path.join(home, 'xdg');
  try {
    const env = {
      ...serverEnv(home),
      OMP_PROFILE: '../invalid',
      PI_CONFIG_DIR: '.omp',
      PI_CODING_AGENT: 'true',
      PI_CODING_AGENT_DIR: path.join(home, '.pi', 'agent'),
      PIG_HOME: path.join(home, '.pig'),
      PIG_CODING_AGENT_DIR: path.join(home, '.pig', 'agent'),
      PIG_USE_PI_DIRS: '0',
      DSH_HOME: path.join(home, '.dsh'),
      CODEX_HOME: path.join(home, '.codex'),
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      XDG_CONFIG_HOME: configHome,
    };
    const { child, url } = await startDashboard(home, env);
    try {
      const report: { rows: Array<{ label: string; warn?: boolean }> } = await (await fetch(`${url}/doctor`)).json();
      expect(report.rows).toContainEqual(expect.objectContaining({ label: 'Oh My Pi profile', warn: true }));
      for (const label of ['🪨 Caveman rule', '🥔 pstack', '🧠 Ponytail']) {
        expect(report.rows.map((row) => row.label)).toEqual(expect.not.arrayContaining([label]));
      }
      expect(report.rows.map((row) => row.label)).toContain('🗜️ RTK binary');
      // CodeGraph stays visible even with no bundle: it warns, never vanishes.
      expect(report.rows).toContainEqual(
        expect.objectContaining({ label: '🕸️ CodeGraph', warn: true, ok: false }),
      );
      expect(report.rows.map((row) => row.label)).not.toContain('🕸️ CodeGraph index');
      const health: { opencodeDir: string } = await (await fetch(`${url}/health`)).json();
      expect(health.opencodeDir).toBe(path.join(configHome, 'opencode'));
    } finally {
      await stopDashboard(child);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 25_000);

test('a malformed settings file fails the save and keeps the dashboard running', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-dashboard-broken-store-'));
  const file = path.join(home, '.tersio', 'settings.json');
  mkdirSync(path.dirname(file), { recursive: true });
  const broken = '{"cavemanDefault":"full",}';
  writeFileSync(file, broken);
  try {
    const { child, url } = await startDashboard(home, repairFixture(home).env);
    try {
      for (const [route, body] of [
        ['/settings', { accent: 'rose' }],
        ['/currency', { currency: 'PHP' }],
      ] as const) {
        const reply = await fetch(`${url}${route}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        expect(reply.status).toBe(400);
        expect(await reply.json()).toMatchObject({ ok: false, error: expect.stringMatching(/is not a JSON object/) });
      }
      expect((await fetch(`${url}/settings`)).status).toBe(200);
      expect(readFileSync(file, 'utf8')).toBe(broken);
    } finally {
      await stopDashboard(child);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 25_000);

test('dashboard saves OMP Tokenfold as a session-only default without changing shared or other host defaults', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-dashboard-omp-mode-'));
  const file = path.join(home, '.tersio', 'settings.json');
  mkdirSync(path.dirname(file), { recursive: true });
  const before = JSON.stringify({ tokenfoldDefault: 'off', hosts: { pi: { tokenfoldDefault: 'on' } } });
  writeFileSync(file, before);
  try {
    const { child, url } = await startDashboard(home, repairFixture(home).env, Boolean(bunRuntime()));
    try {
      const save = (body: Record<string, unknown>) =>
        fetch(`${url}/settings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      const accepted = await save({
        host: 'omp',
        tokenfoldDefault: 'on',
        cavemanDefault: 'full',
        trim2Default: true,
      });
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toMatchObject({
        ok: true,
        tokenfoldDefault: 'on',
        warning: expect.stringContaining('session-only transport'),
      });
      const afterOn = JSON.parse(readFileSync(file, 'utf8'));
      expect(afterOn.tokenfoldDefault).toBe('off');
      expect(afterOn.hosts?.pi?.tokenfoldDefault).toBe('on');
      expect(afterOn.hosts?.omp).toMatchObject({ tokenfoldDefault: 'on', cavemanDefault: 'full', trim2Default: true });
      const getAfterOn: { hosts?: Record<string, { trim2Default?: boolean }> } = await (
        await fetch(`${url}/settings`)
      ).json();
      expect(getAfterOn.hosts?.omp?.trim2Default).toBe(true);
      const trim2 = await (await fetch(`${url}/api/trim2`)).json();
      expect(trim2.hosts).toMatchObject({
        pi: { bytesSaved: expect.any(Number), calls: expect.any(Number), retrievals: expect.any(Number) },
        pig: { bytesSaved: expect.any(Number), calls: expect.any(Number), retrievals: expect.any(Number) },
        omp: { bytesSaved: expect.any(Number), calls: expect.any(Number), retrievals: expect.any(Number) },
        opencode: { bytesSaved: expect.any(Number), calls: expect.any(Number), retrievals: expect.any(Number) },
        dsh: { bytesSaved: expect.any(Number), calls: expect.any(Number), retrievals: expect.any(Number) },
      });
      expect((await save({ host: 'omp', trim2Default: false })).status).toBe(200);
      expect((await save({ host: 'opencode', trim2Default: true })).status).toBe(200);
      expect(JSON.parse(readFileSync(file, 'utf8')).hosts.opencode.trim2Default).toBe(true);
      expect((await save({ host: 'dsh', trim2Default: true })).status).toBe(200);
      expect(JSON.parse(readFileSync(file, 'utf8')).hosts.dsh.trim2Default).toBe(true);
      expect(JSON.parse(readFileSync(file, 'utf8')).hosts.omp.trim2Default).toBe(false);

      expect((await save({ host: 'omp', tokenfoldDefault: 'off' })).status).toBe(200);
      const afterOff = JSON.parse(readFileSync(file, 'utf8'));
      expect(afterOff.tokenfoldDefault).toBe('off');
      expect(afterOff.hosts?.pi?.tokenfoldDefault).toBe('on');
      expect(afterOff.hosts?.omp ?? {}).not.toHaveProperty('tokenfoldDefault');
      expect((await save({ host: 'omp', tokenfoldDefault: 'inherit' })).status).toBe(200);
      const shared = await save({ tokenfoldDefault: 'on' });
      expect(shared.status).toBe(200);
      expect(await shared.json()).toMatchObject({
        ok: true,
        tokenfoldDefault: 'on',
        warning: expect.stringContaining(
          'discovery, prewarm, judgment, Vertex, and other unsupported APIs may bypass it',
        ),
      });
      expect(JSON.parse(readFileSync(file, 'utf8')).tokenfoldDefault).toBe('on');
      expect((await save({ host: 'omp', tokenfoldDefault: 'off' })).status).toBe(200);
      expect(JSON.parse(readFileSync(file, 'utf8')).hosts.omp.tokenfoldDefault).toBe('off');
      const beforeInherit = readFileSync(file, 'utf8');
      const inherit = await save({ host: 'omp', tokenfoldDefault: 'inherit' });
      expect(inherit.status).toBe(200);
      const afterInherit = JSON.parse(readFileSync(file, 'utf8'));
      expect(afterInherit.hosts?.omp ?? {}).not.toHaveProperty('tokenfoldDefault');
      expect(readFileSync(file, 'utf8')).not.toBe(beforeInherit);
      expect((await save({ host: 'pi', tokenfoldDefault: 'on' })).status).toBe(200);
    } finally {
      await stopDashboard(child);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 25_000);

test('dashboard saves CodeGraph defaults for every host that can reach it', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-dashboard-codegraph-hosts-'));
  try {
    const { child, url } = await startDashboard(home);
    try {
      for (const host of ['omp', 'pi', 'pig', 'opencode']) {
        const response = await fetch(`${url}/settings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ host, codegraphDefault: 'off' }),
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ ok: true, codegraphDefault: 'off' });
      }
      // Codex loads no extension, but its edit-sync hook rides the flag, so the toggle reaches it.
      const codexResponse = await fetch(`${url}/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ host: 'codex', codegraphDefault: 'on' }),
      });
      expect(await codexResponse.json()).toMatchObject({ ok: true, codegraphDefault: 'on' });
      // Claude Code reaches CodeGraph through the Tersio MCP tool its plugin bundle mounts.
      const claudeResponse = await fetch(`${url}/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ host: 'claude', codegraphDefault: 'on' }),
      });
      expect(await claudeResponse.json()).toMatchObject({ ok: true, codegraphDefault: 'on' });
    } finally {
      await stopDashboard(child);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('saving the sync target with a blank passphrase keeps the saved one', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-dashboard-sync-passphrase-'));
  const syncFile = path.join(home, '.tersio', 'sync.json');
  try {
    const { child, url } = await startDashboard(home, serverEnv(home), Boolean(bunRuntime()));
    try {
      const save = (passphrase: string) =>
        fetch(`${url}/api/sync`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mode: 'github',
            passphrase,
            target: { repository: 'me/backups', branch: 'main', folder: '', token: 'ghp_test' },
          }),
        });
      expect((await save('first secret')).status).toBe(200);
      expect((await save('')).status).toBe(200);
      expect(JSON.parse(readFileSync(syncFile, 'utf8')).passphrase).toBe('first secret');
      expect((await save('second secret')).status).toBe(200);
      expect(JSON.parse(readFileSync(syncFile, 'utf8')).passphrase).toBe('second secret');
    } finally {
      await stopDashboard(child);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 25_000);

test('saving an Azure sync target stores the SAS token and rejects invalid targets', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-dashboard-sync-azure-'));
  const syncFile = path.join(home, '.tersio', 'sync.json');
  try {
    const { child, url } = await startDashboard(home, serverEnv(home), Boolean(bunRuntime()));
    try {
      const save = (body: unknown) =>
        fetch(`${url}/api/sync`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      const valid = await save({
        mode: 'azure',
        passphrase: 'secret',
        target: { account: 'acct', container: 'backups', prefix: 'nightly', sas: 'sv=1&sig=abc' },
      });
      expect(valid.status).toBe(200);
      expect(JSON.parse(readFileSync(syncFile, 'utf8')).config.azure).toMatchObject({
        account: 'acct',
        container: 'backups',
        prefix: 'nightly',
        sas: 'sv=1&sig=abc',
      });
      expect((await save({ mode: 'dropbox', target: {} })).status).toBe(400);
      expect(
        (
          await save({
            mode: 'azure',
            target: { account: 'acct', container: 'backups', sas: 'sv=1' },
          })
        ).status,
      ).toBe(400);
      expect(JSON.parse(readFileSync(syncFile, 'utf8')).config.azure.sas).toBe('sv=1&sig=abc');
      for (const route of ['/api/sync/restore', '/api/sync/delete']) {
        const unsafe = await fetch(`${url}${route}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: '../evil.tsb' }),
        });
        expect(unsafe.status).toBe(400);
      }
    } finally {
      await stopDashboard(child);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 25_000);

type McpScenario = 'dashboard' | 'plain' | 'unavailable';

async function exerciseMcp(
  args: string[],
  scenario: McpScenario,
  options: { blockedPort?: number; terminate?: boolean; repairExitCode?: number } = {},
): Promise<void> {
  const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-mcp-dashboard-'));
  const repair = options.repairExitCode === undefined ? undefined : repairFixture(home, options.repairExitCode);
  const program = repair ? sourceCli() : { runtime: process.execPath, entry: installer };
  const child = spawn(program.runtime, [program.entry, ...args], {
    cwd: root,
    env: { ...(repair?.env ?? serverEnv(home)), ...(options.terminate ? { TERSIO_RUNTIME: 'node' } : {}) },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const { promise: exited, resolve: resolveExit } = withResolvers<{
    code: number | null;
    signal: NodeJS.Signals | null;
    error?: Error;
  }>();
  child.once('error', (error) => resolveExit({ code: null, signal: null, error }));
  child.once('close', (code, signal) => resolveExit({ code, signal }));
  // Fake timers cannot drive a real child process or its I/O.
  const watchdog = setTimeout(() => {
    child.stdin.destroy();
    child.kill('SIGKILL');
  }, 15_000);
  const waitForOutput = (predicate: () => boolean): Promise<void> => {
    const { promise, resolve, reject } = withResolvers<void>();
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      child.stdout.off('data', check);
      child.stderr.off('data', check);
      if (error) reject(error);
      else resolve();
    };
    const check = (): void => {
      if (predicate()) finish();
    };
    child.stdout.on('data', check);
    child.stderr.on('data', check);
    void exited.then(({ code, signal, error }) =>
      finish(error ?? new Error(`MCP exited before expected output: ${code ?? signal}\n${stdout}\n${stderr}`)),
    );
    check();
    return promise;
  };
  let pendingRepair: Promise<Response> | undefined;
  try {
    let url: string | undefined;
    if (scenario === 'dashboard') {
      await waitForOutput(() => /\[ok\] Dashboard live → http:\/\/\S+\r?\n/.test(stderr));
      url = /\[ok\] Dashboard live → (http:\/\/\S+)\r?\n/.exec(stderr)?.[1];
      if (!url) throw new Error(`MCP dashboard URL missing: ${stderr}`);
      const address = new URL(url);
      expect(address.hostname).toBe('127.0.0.1');
    } else if (scenario === 'unavailable') {
      await waitForOutput(() => stderr.includes('[warn] MCP dashboard unavailable:'));
    }

    child.stdin.write(
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        { jsonrpc: '2.0', id: 3, method: 'resources/list' },
      ]
        .map((message) => JSON.stringify(message))
        .join('\n') + '\n',
    );
    await waitForOutput(() => stdout.split('\n').length >= 4);

    if (url) {
      const response = await fetch(`${url}/api/build`, { signal: AbortSignal.timeout(5_000) });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(expect.objectContaining({ id: expect.any(String) }));
      if (repair) {
        pendingRepair = fetch(`${url}/doctor/fix`, { method: 'POST', signal: AbortSignal.timeout(12_000) });
        await vi.waitFor(() => expect(existsSync(repair.started)).toBe(true), { timeout: 10_000, interval: 20 });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' })}\n`);
        await waitForOutput(() => stdout.includes('"id":4'));
        writeFileSync(repair.release, '');
        const fixed = await pendingRepair;
        expect(fixed.status).toBe(200);
        expect(await fixed.json()).toEqual({
          ok: options.repairExitCode === 0,
          failed: options.repairExitCode === 0 ? [] : ['ponytail'],
        });
        await waitForOutput(() => stderr.includes(options.repairExitCode === 0 ? '[ok] ponytail' : '[fail] ponytail'));
        expect(stderr).toContain('Doctor --fix: restoring plugin extension files');
      }
    }

    if (options.terminate) child.kill('SIGTERM');
    else child.stdin.end();
    const exit = await exited;
    expect(exit.error).toBeUndefined();
    if (options.terminate) expect(exit.signal).toBe('SIGTERM');
    else expect(exit).toMatchObject({ code: 0, signal: null });

    if (url) {
      await expect(fetch(`${url}/api/build`, { signal: AbortSignal.timeout(5_000) })).rejects.toThrow(
        /ECONNREFUSED|ECONNRESET|fetch failed/,
      );
    }
    expect(stdout.endsWith('\n')).toBe(true);
    const messages: unknown[] = stdout
      .slice(0, -1)
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(messages).toHaveLength(repair ? 4 : 3);
    expect(messages.slice(0, 3)).toMatchObject([
      { jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'tersio' } } },
      {
        jsonrpc: '2.0',
        id: 2,
        result: {
          tools: [
            { name: 'tersio_stats' },
            { name: 'tersio_activity' },
            { name: 'tersio_hosts' },
            { name: 'tersio_sessions' },
            { name: 'tersio_modes' },
            { name: 'tersio_tokenfold' },
            { name: 'tersio_codegraph' },
          ],
        },
      },
      {
        jsonrpc: '2.0',
        id: 3,
        result: { resources: [{ uri: 'tersio://settings' }, { uri: 'tersio://hosts' }] },
      },
    ]);
    if (repair) expect(messages[3]).toMatchObject({ jsonrpc: '2.0', id: 4, result: { tools: expect.any(Array) } });
    if (scenario === 'plain') {
      expect(stderr).not.toContain('[ok] Dashboard live');
      expect(stderr).not.toContain('[warn] MCP dashboard unavailable:');
    } else if (scenario === 'unavailable') {
      expect(stderr).toMatch(/\[warn\] MCP dashboard unavailable: [^\r\n]+\n/);
      expect(stderr).not.toContain('[ok] Dashboard live');
      // Node's listen error names the port without an errno code; the message must still be that port.
      if (options.blockedPort !== undefined) {
        expect(stderr).toContain(
          `MCP dashboard unavailable: Failed to start server. Is port ${options.blockedPort} in use?`,
        );
      }
    }
  } finally {
    if (repair) writeFileSync(repair.release, '');
    if (pendingRepair) await pendingRepair.catch(() => undefined);
    child.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    clearTimeout(watchdog);
    rmSync(home, { recursive: true, force: true });
  }
}

test('MCP optionally serves the dashboard and closes it when stdin ends', async () => {
  await expect(exerciseMcp(['mcp', '--dashboard', '--port', '0'], 'dashboard')).resolves.toBeUndefined();
}, 25_000);

test.skipIf(!bunRuntime() || process.platform !== 'linux')(
  'MCP opens its embedded dashboard or a verified existing dashboard, never another service',
  async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-mcp-open-'));
    const bin = path.join(home, 'bin');
    const opened = path.join(home, 'opened');
    fakeExecutable(bin, 'xdg-open', `printf '%s\\n' "$1" >> "${opened}"`, '');
    const env = { ...serverEnv(home), PATH: `${bin}${path.delimiter}${process.env.PATH}` };
    const program = sourceCli();
    const launch = (port: number) => {
      const child = spawn(program.runtime, [program.entry, 'mcp', '--dashboard', '--open', '--port', String(port)], {
        cwd: root,
        env,
      });
      children.add(child);
      child.once('close', () => children.delete(child));
      return child;
    };
    const stop = async (child: ChildProcess) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
      child.stdin?.end();
      const finished = await Promise.race([
        closed.then(() => true),
        // Real subprocess: no deterministic signal if it ignores stdin, so bound the hang and SIGKILL.
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2_000)),
      ]);
      if (!finished) {
        child.kill('SIGKILL');
        await closed;
      }
    };
    let existing: ChildProcess | undefined;
    const children = new Set<ChildProcess>();
    const blocker = http.createServer((_req, res) => res.end('not tersio'));
    try {
      const embedded = launch(0);
      try {
        await vi.waitFor(() => expect(existsSync(opened)).toBe(true), { timeout: 10_000 });
        expect(readFileSync(opened, 'utf8')).toMatch(/^http:\/\/127\.0\.0\.1:\d+/);
      } finally {
        await stop(embedded);
      }
      writeFileSync(opened, '');
      const dashboard = await startDashboard(home, env, true);
      existing = dashboard.child;
      const reused = launch(Number(new URL(dashboard.url).port));
      try {
        await vi.waitFor(() => expect(readFileSync(opened, 'utf8')).toContain(dashboard.url), { timeout: 10_000 });
      } finally {
        await stop(reused);
      }
      writeFileSync(opened, '');
      await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
      const address = blocker.address();
      if (!address || typeof address === 'string') throw new Error('No TCP address');
      const foreign = launch(address.port);
      let stderr = '';
      foreign.stderr?.on('data', (chunk) => {
        stderr += String(chunk);
      });
      try {
        await vi.waitFor(() => expect(stderr).toContain('[warn] MCP dashboard unavailable:'), { timeout: 10_000 });
        expect(readFileSync(opened, 'utf8')).toBe('');
      } finally {
        await stop(foreign);
      }
    } finally {
      await Promise.all([...children].map((child) => stop(child)));
      if (existing) await stopDashboard(existing);
      if (blocker.listening) await closeBlocker(blocker);
      rmSync(home, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!bunRuntime()).each([0, 1])(
  'MCP doctor repair keeps stdout valid during npm exit %i',
  async (repairExitCode) => {
    await expect(
      exerciseMcp(['mcp', '--dashboard', '--port', '0', '--verbose'], 'dashboard', { repairExitCode }),
    ).resolves.toBeUndefined();
  },
  25_000,
);

test.skipIf(!bunRuntime())(
  'standalone dashboard keeps doctor repair logs on stdout',
  async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-dashboard-repair-'));
    try {
      const repair = repairFixture(home);
      const { child, url } = await startDashboard(home, repair.env, true);
      let stdout = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      let pendingRepair: Promise<Response> | undefined;
      try {
        pendingRepair = fetch(`${url}/doctor/fix`, { method: 'POST', signal: AbortSignal.timeout(12_000) });
        await vi.waitFor(() => expect(existsSync(repair.started)).toBe(true), { timeout: 10_000, interval: 20 });
        writeFileSync(repair.release, '');
        const fixed = await pendingRepair;
        expect(fixed.status).toBe(200);
        expect(await fixed.json()).toEqual({ ok: true, failed: [] });
        await vi.waitFor(() => expect(stdout).toContain('[ok] ponytail'), { timeout: 5_000, interval: 20 });
        expect(stdout).toContain('Doctor --fix: restoring plugin extension files');
      } finally {
        writeFileSync(repair.release, '');
        if (pendingRepair) await pendingRepair.catch(() => undefined);
        await stopDashboard(child);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
  25_000,
);

test('MCP without the dashboard flag stays on stdio', async () => {
  await expect(exerciseMcp(['mcp', '--port', '0'], 'plain')).resolves.toBeUndefined();
}, 25_000);

test('MCP stays available when its dashboard cannot bind', async () => {
  await expect(exerciseMcp(['mcp', '--dashboard', '--port', '65536'], 'unavailable')).resolves.toBeUndefined();
}, 25_000);

test.skipIf(
  process.platform === 'win32' || (!process.versions.bun && Number(process.versions.node.split('.')[0]) < 22),
)(
  'MCP dashboard exits on SIGTERM with stdin still open',
  async () => {
    await expect(
      exerciseMcp(['mcp', '--dashboard', '--port', '0'], 'dashboard', { terminate: true }),
    ).resolves.toBeUndefined();
  },
  25_000,
);

test('MCP dashboard refuses a busy port instead of moving', async () => {
  const blocker = http.createServer();
  const { promise: listening, resolve: resolveListening, reject: rejectListening } = withResolvers<void>();
  const controller = new AbortController();
  // The port reservation uses the real network, so fake timers cannot enforce its deadline.
  const timer = setTimeout(() => {
    controller.abort();
    rejectListening(new Error('Port reservation timed out'));
  }, 5_000);
  blocker.once('error', (error) => {
    clearTimeout(timer);
    rejectListening(error);
  });
  blocker.listen({ port: 0, host: '127.0.0.1', signal: controller.signal }, () => {
    clearTimeout(timer);
    resolveListening();
  });
  await listening;
  try {
    const address = blocker.address();
    if (!address || typeof address === 'string') throw new Error('Port reservation has no TCP address');
    // Unavailable, not dashboard: MCP must stay on stdio and name the port it could not bind.
    await expect(
      exerciseMcp(['mcp', '--dashboard', '--port', String(address.port)], 'unavailable', {
        blockedPort: address.port,
      }),
    ).resolves.toBeUndefined();
  } finally {
    await closeBlocker(blocker);
  }
}, 25_000);

test('MCP stays available when port 65535 is already in use', async () => {
  const blocker = http.createServer();
  const { promise: reservation, resolve: resolveReservation, reject: rejectReservation } = withResolvers<boolean>();
  const controller = new AbortController();
  // A real network reservation cannot be bounded by fake timers.
  const timer = setTimeout(() => {
    controller.abort();
    rejectReservation(new Error('Port reservation timed out'));
  }, 5_000);
  blocker.once('error', (error: NodeJS.ErrnoException) => {
    clearTimeout(timer);
    if (error.code === 'EADDRINUSE') resolveReservation(false);
    else rejectReservation(error);
  });
  blocker.listen({ port: 65535, host: '127.0.0.1', signal: controller.signal }, () => {
    clearTimeout(timer);
    resolveReservation(true);
  });
  const reserved = await reservation;
  try {
    await expect(
      exerciseMcp(['mcp', '--dashboard', '--port', '65535'], 'unavailable', { blockedPort: 65535 }),
    ).resolves.toBeUndefined();
  } finally {
    if (reserved) await closeBlocker(blocker);
  }
}, 25_000);
