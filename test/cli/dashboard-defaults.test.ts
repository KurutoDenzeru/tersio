import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

import { withResolvers } from '../../extensions/shared/utils.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const installer = path.join(root, 'dist', 'tersio.js');

function serverEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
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
    TERSIO_RESET_FILE: path.join(home, 'reset.json'),
  };
}

// A real child process needs wall-clock watchdogs; fake timers cannot drive its startup or exit.
function startDashboard(home: string): Promise<{ child: ChildProcess; url: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let out = '';
    const done = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const child = spawn(process.execPath, [installer, 'dashboard', '--port', '0'], {
      cwd: root,
      env: serverEnv(home),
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

test('dashboard saves CodeGraph defaults only for hosts that load its extension', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-dashboard-codegraph-hosts-'));
  const settingsFile = path.join(home, '.tersio', 'settings.json');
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
      for (const host of ['claude']) {
        const before = readFileSync(settingsFile, 'utf8');
        const response = await fetch(`${url}/settings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ host, codegraphDefault: 'on' }),
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          ok: false,
          error: `CodeGraph is not supported for ${host}`,
        });
        expect(readFileSync(settingsFile, 'utf8')).toBe(before);
      }
    } finally {
      await stopDashboard(child);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

type McpScenario = 'dashboard' | 'plain' | 'unavailable';

async function exerciseMcp(
  args: string[],
  scenario: McpScenario,
  options: { blockedPort?: number; terminate?: boolean } = {},
): Promise<void> {
  const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-mcp-dashboard-'));
  const child = spawn(process.execPath, [installer, ...args], {
    cwd: root,
    env: { ...serverEnv(home), ...(options.terminate ? { TERSIO_RUNTIME: 'node' } : {}) },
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
    }

    if (options.terminate) child.kill('SIGTERM');
    else child.stdin.end();
    const exit = await exited;
    expect(exit.error).toBeUndefined();
    if (options.terminate) expect(exit.signal).toBe('SIGTERM');
    else expect(exit).toMatchObject({ code: 0, signal: null });

    if (url) {
      await expect(fetch(`${url}/api/build`, { signal: AbortSignal.timeout(5_000) })).rejects.toThrow();
    }
    expect(stdout.endsWith('\n')).toBe(true);
    const messages: unknown[] = stdout.slice(0, -1).split('\n').map((line) => JSON.parse(line));
    expect(messages).toHaveLength(3);
    expect(messages).toMatchObject([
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
            { name: 'tersio_headroom' },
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
    child.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    clearTimeout(watchdog);
    rmSync(home, { recursive: true, force: true });
  }
}

test('MCP optionally serves the dashboard and closes it when stdin ends', async () => {
  await exerciseMcp(['mcp', '--dashboard', '--port', '0'], 'dashboard');
}, 25_000);

test('MCP without the dashboard flag stays on stdio', async () => {
  await exerciseMcp(['mcp', '--port', '0'], 'plain');
}, 25_000);

test('MCP stays available when its dashboard cannot bind', async () => {
  await exerciseMcp(['mcp', '--dashboard', '--port', '65536'], 'unavailable');
}, 25_000);

test.skipIf(process.platform === 'win32' || (!process.versions.bun && Number(process.versions.node.split('.')[0]) < 22))(
  'MCP dashboard exits on SIGTERM with stdin still open',
  async () => {
    await exerciseMcp(['mcp', '--dashboard', '--port', '0'], 'dashboard', { terminate: true });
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
    await exerciseMcp(['mcp', '--dashboard', '--port', String(address.port)], 'unavailable', {
      blockedPort: address.port,
    });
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
    await exerciseMcp(['mcp', '--dashboard', '--port', '65535'], 'unavailable', {
      blockedPort: 65535,
    });
  } finally {
    if (reserved) await closeBlocker(blocker);
  }
}, 25_000);
