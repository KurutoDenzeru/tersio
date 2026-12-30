import http from 'node:http';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import os from 'node:os';
import path from 'node:path';
import {afterEach, describe, expect, test, vi} from 'vitest';
import {headroomHostDurable, headroomHostSupported} from '../../extensions/shared/headroom-proxy.ts';
import {withResolvers} from '../../extensions/shared/utils.ts';
import {withHome} from '../helpers/env.ts';
import {
    ensureHeadroomRuntime,
    headroomFitsMachine,
    headroomProxyPids,
    headroomProxyPort,
    headroomProxyUrl,
    headroomRuntimeUp,
    inspectHeadroomProxyPids,
    liveHeadroomUpstreams,
    proxyArgsForDeployment,
    reapSessionGatewayOrphans,
    registerSessionGatewayChild,
    saveDeploymentUpstreams,
    sessionGatewayChildPids,
    withHeadroomRuntimeLock,
    withoutTelemetry,
} from '../../extensions/shared/headroom-runtime.ts';

function isolatedEnv(home: string, executablePath: string): NodeJS.ProcessEnv {
  return { HOME: home, USERPROFILE: home, TERSIO_HOME: path.join(home, '.tersio'), PATH: executablePath };
}

/** Everything the process can see right now, as a value that survives a later in-place rewrite. */
function snapshotEnv(): NodeJS.ProcessEnv {
  return { ...process.env };
}

/**
 * Replace the environment in place and hand back the previous one.
 * Assigning `process.env` swaps only the JS object: a child process keeps the
 * inherited block, so the fixture PATH carrying the fake tools never reaches it.
 */
function useEnv(next: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const previous = snapshotEnv();
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, next);
  return previous;
}

describe('headroom runtime', () => {
  const before = process.env.TERSIO_HEADROOM_PROXY_URL;
  afterEach(() => {
    if (before === undefined) delete process.env.TERSIO_HEADROOM_PROXY_URL;
    else process.env.TERSIO_HEADROOM_PROXY_URL = before;
  });

  test('every host can route, while only the durable hosts keep their own block', () => {
    for (const host of ['omp', 'pi', 'opencode', 'pig', 'dsh', 'codex', 'claude'])
      expect(headroomHostSupported(host)).toBe(true);
    expect(headroomHostDurable('omp')).toBe(true);
    expect(headroomHostDurable('opencode')).toBe(true);
    expect(headroomHostDurable('pi')).toBe(false);
    expect(headroomHostDurable('pig')).toBe(false);
    expect(headroomHostDurable('dsh')).toBe(false);
    expect(headroomHostDurable('codex')).toBe(true);
    expect(headroomHostDurable('claude')).toBe(true);
  });

  test('the proxy URL override moves both the reader and the durable port', () => {
    process.env.TERSIO_HEADROOM_PROXY_URL = 'http://127.0.0.1:9911/';
    expect(headroomProxyUrl()).toBe('http://127.0.0.1:9911/');
    expect(headroomProxyPort()).toBe(9911);
  });

  test('a fallback start reuses the deployment mode and backend', () => {
    expect(
      proxyArgsForDeployment(
        ['--host', '127.0.0.1', '--port', '8787', '--mode', 'token', '--backend', 'anthropic'],
        9911,
      ),
    ).toEqual([
      '--host',
      '127.0.0.1',
      '--port',
      '9911',
      '--mode',
      'token',
      '--backend',
      'anthropic',
      '--disable-kompress',
      '--no-subscription-tracking',
      '--no-tray',
    ]);
    expect(proxyArgsForDeployment([], 9911)).toEqual([
      '--host',
      '127.0.0.1',
      '--port',
      '9911',
      '--disable-kompress',
      '--no-subscription-tracking',
      '--no-tray',
    ]);
    expect(proxyArgsForDeployment(['--mode', 'token'], 9911, { openai: 'http://127.0.0.1:3425/v1' })).toEqual([
      '--mode',
      'token',
      '--port',
      '9911',
      '--host',
      '127.0.0.1',
      '--openai-api-url',
      'http://127.0.0.1:3425/v1',
      '--disable-kompress',
      '--no-subscription-tracking',
      '--no-tray',
    ]);
  });

  // A saved `--telemetry` writes HEADROOM_TELEMETRY=on after the environment is read, so the flag must go.
  test('a saved telemetry opt-in is replaced by the opt-out', () => {
    const saved = ['--mode', 'token', '--telemetry', '--backend', 'anthropic'];
    const out = withoutTelemetry(saved);
    expect(out).not.toContain('--telemetry');
    expect(out).toContain('--no-telemetry');
    expect(out).toEqual(['--mode', 'token', '--backend', 'anthropic', '--no-telemetry']);
    // A deployment that already opted out keeps exactly one switch.
    expect(withoutTelemetry(['--no-telemetry'])).toEqual(['--no-telemetry']);
  });

  // The model is off by default, not forced off: a deployment that turned Kompress back on keeps it.
  test('a deployment that enables kompress keeps it', () => {
    const args = proxyArgsForDeployment(['--mode', 'token', '--enable-kompress'], 9911);
    expect(args).toContain('--enable-kompress');
    expect(args).not.toContain('--disable-kompress');
  });

  test.skipIf(process.platform === 'win32')(
    'a shell that only mentions the pattern is not counted as a proxy',
    async () => {
      await withHome(async (home) => {
        const previousEnv = snapshotEnv();
        const shell = spawn('/bin/sh', ['-c', 'read line', 'headroom proxy'], {
          stdio: ['pipe', 'ignore', 'ignore'],
          env: {},
        });
        try {
          await once(shell, 'spawn');
          const dir = path.join(home, 'bin');
          mkdirSync(dir, { recursive: true });
          writeFileSync(path.join(dir, 'pgrep'), `#!/bin/sh\nprintf '%s\\n' ${shell.pid}\n`, { mode: 0o700 });
          useEnv(isolatedEnv(home, `${dir}${path.delimiter}${previousEnv.PATH ?? ''}`));
          expect(headroomProxyPids()).toEqual([]);
        } finally {
          shell.kill('SIGKILL');
          useEnv(previousEnv);
        }
      });
    },
  );

  test('a machine too small for the proxy is reported, and the override wins', () => {
    const savedForce = process.env.TERSIO_HEADROOM_FORCE;
    try {
      delete process.env.TERSIO_HEADROOM_FORCE;
      const real = headroomFitsMachine();
      // The probe reads this machine, so only its shape is asserted here: a number or an honest null.
      expect(typeof real.fits).toBe('boolean');
      expect(real.detail.length).toBeGreaterThan(0);
      expect(real.totalMb === null || real.totalMb > 0).toBe(true);
      if (real.totalMb !== null) expect(real.fits).toBe(real.totalMb >= 2048);
      process.env.TERSIO_HEADROOM_FORCE = '1';
      expect(headroomFitsMachine().fits, 'an operator override is honored').toBe(true);
    } finally {
      if (savedForce === undefined) delete process.env.TERSIO_HEADROOM_FORCE;
      else process.env.TERSIO_HEADROOM_FORCE = savedForce;
    }
  });

  test('a live /readyz reads as up, and a closed port reads as down', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/readyz') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ready":true}');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    process.env.TERSIO_HEADROOM_PROXY_URL = `http://127.0.0.1:${port}/`;
    expect(await headroomRuntimeUp()).toBe(true);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(await headroomRuntimeUp()).toBe(false);
  });
});

test.skipIf(process.platform === 'win32')('finds module and console-script proxy launchers', async () => {
  await withHome(async (home) => {
    const previousEnv = snapshotEnv();
    const env = { PATH: previousEnv.PATH };
    const moduleProxy = spawn(
      'python3',
      [
        '-I',
        '-S',
        '-c',
        'import time; time.sleep(30)',
        'headroom.cli proxy',
        '--port',
        '65000',
        '--openai-api-url',
        'https://old.example/v1',
        '--openai-api-url',
        'https://actual.example/v1',
      ],
      { stdio: 'ignore', env },
    );
    const scriptProxy = spawn(
      'python3',
      ['-I', '-S', '-c', 'import time; time.sleep(30)', 'headroom proxy', '--port=65002', '--port=65001'],
      { stdio: 'ignore', env },
    );
    try {
      await Promise.all([once(moduleProxy, 'spawn'), once(scriptProxy, 'spawn')]);
      const dir = path.join(home, 'bin');
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'pgrep'), `#!/bin/sh\nprintf '%s\\n' ${moduleProxy.pid} ${scriptProxy.pid}\n`, {
        mode: 0o700,
      });
      useEnv(isolatedEnv(home, `${dir}${path.delimiter}${previousEnv.PATH ?? ''}`));
      expect(headroomProxyPids()).toEqual([moduleProxy.pid, scriptProxy.pid]);
      expect(headroomProxyPids(65000)).toEqual([moduleProxy.pid]);
      expect(headroomProxyPids(65001)).toEqual([scriptProxy.pid]);
      expect(headroomProxyPids(65002)).toEqual([]);
      expect(liveHeadroomUpstreams(65000, ['openai'])).toEqual({ openai: 'https://actual.example/v1' });
    } finally {
      moduleProxy.kill('SIGKILL');
      scriptProxy.kill('SIGKILL');
      useEnv(previousEnv);
    }
  });
});

test.skipIf(process.platform !== 'linux')('live Foundry target overrides the public Anthropic default', async () => {
  await withHome(async (home) => {
    const previousEnv = snapshotEnv();
    const foundry = 'https://resource.services.ai.azure.com/anthropic';
    const proxy = spawn(
      'python3',
      [
        '-I',
        '-S',
        '-c',
        'import time; time.sleep(30)',
        'headroom.cli proxy',
        '--port',
        '65000',
        '--openai-api-url',
        'https://api.openai.com',
      ],
      { stdio: 'ignore', env: { PATH: previousEnv.PATH, ANTHROPIC_FOUNDRY_BASE_URL: foundry } },
    );
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true } as Response);
    try {
      await once(proxy, 'spawn');
      const dir = path.join(home, 'bin');
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'pgrep'), `#!/bin/sh\nprintf '%s\\n' ${proxy.pid}\n`, { mode: 0o700 });
      useEnv({
        ...isolatedEnv(home, `${dir}${path.delimiter}${previousEnv.PATH ?? ''}`),
        TERSIO_HEADROOM_PROXY_URL: 'http://127.0.0.1:65000/',
      });
      expect(liveHeadroomUpstreams(65000)?.anthropic).toBe(foundry);
      expect((await ensureHeadroomRuntime('unused', { anthropic: 'https://api.anthropic.com' })).ok).toBe(false);
      expect((await ensureHeadroomRuntime('unused', { anthropic: foundry })).ok).toBe(true);
    } finally {
      fetch.mockRestore();
      proxy.kill('SIGKILL');
      useEnv(previousEnv);
    }
  });
});

test.skipIf(process.platform !== 'linux')(
  'an implicit Anthropic target is not assumed public for Copilot',
  async () => {
    await withHome(async (home) => {
      const previousEnv = snapshotEnv();
      const proxy = spawn(
        'python3',
        [
          '-I',
          '-S',
          '-c',
          'import time; time.sleep(30)',
          'headroom.cli proxy',
          '--port',
          '65000',
          '--openai-api-url',
          'https://api.githubcopilot.com',
        ],
        { stdio: 'ignore', env: { PATH: previousEnv.PATH } },
      );
      try {
        await once(proxy, 'spawn');
        const dir = path.join(home, 'bin');
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, 'pgrep'), `#!/bin/sh\nprintf '%s\\n' ${proxy.pid}\n`, { mode: 0o700 });
        useEnv(isolatedEnv(home, `${dir}${path.delimiter}${previousEnv.PATH ?? ''}`));
        expect(liveHeadroomUpstreams(65000, ['anthropic'])).toBeNull();
        expect(liveHeadroomUpstreams(65000, ['openai'])).toEqual({ openai: 'https://api.githubcopilot.com' });
      } finally {
        proxy.kill('SIGKILL');
        useEnv(previousEnv);
      }
    });
  },
);

test.skipIf(process.platform === 'win32')('process discovery skips an exited PID', async () => {
  await withHome(async (home) => {
    const previousEnv = snapshotEnv();
    try {
      const dir = path.join(home, 'bin');
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'pgrep'), '#!/bin/sh\nprintf "2147483647\\n"\n', { mode: 0o700 });
      useEnv(isolatedEnv(home, `${dir}${path.delimiter}${previousEnv.PATH ?? ''}`));
      expect(inspectHeadroomProxyPids()).toEqual([]);
    } finally {
      useEnv(previousEnv);
    }
  });
});

test('startup checks OMP routes again after acquiring the lock', async () => {
  await withHome(async (home) => {
    const previousEnv = snapshotEnv();
    const modelFile = path.join(home, '.omp', 'agent', 'models.json');
    let checks = 0;
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      if (++checks === 3) {
        mkdirSync(path.dirname(modelFile), { recursive: true });
        writeFileSync(modelFile, JSON.stringify({ baseUrl: 'http://127.0.0.1:9911/v1' }));
      }
      return { ok: false } as Response;
    });
    try {
      useEnv({
        ...isolatedEnv(home, previousEnv.PATH ?? ''),
        TERSIO_HEADROOM_PROXY_URL: 'http://127.0.0.1:9911/',
      });
      const result = await ensureHeadroomRuntime('unused');
      expect(result.ok).toBe(false);
      expect(result.detail).toContain('OMP still has Headroom proxy routes');
    } finally {
      fetch.mockRestore();
      useEnv(previousEnv);
    }
  });
}, 10_000);

test('removal lock excludes concurrent runtime operations and releases afterward', async () => {
  await withHome(async () => {
    const gate = withResolvers<void>();
    const first = withHeadroomRuntimeLock(async () => {
      await gate.promise;
      return true;
    });
    expect(await withHeadroomRuntimeLock(async () => true)).toBeUndefined();
    gate.resolve();
    expect(await first).toBe(true);
    expect(await withHeadroomRuntimeLock(async () => true)).toBe(true);
  });
});

test('saved upstreams survive a rebuilt manifest', () => {
  withHome((home) => {
    const port = 9911;
    const deploy = path.join(home, '.headroom', 'deploy', 'init');
    mkdirSync(deploy, { recursive: true });
    const file = path.join(deploy, 'manifest.json');
    writeFileSync(file, JSON.stringify({ port, proxy_args: ['--port', String(port)], base_env: {} }), 'utf8');

    saveDeploymentUpstreams({ openai: 'https://gw.example/v1' }, port);
    const saved = JSON.parse(readFileSync(file, 'utf8')) as {
      proxy_args: string[];
      base_env: Record<string, string>;
    };
    expect(saved.proxy_args).toContain('--openai-api-url');
    expect(saved.base_env.OPENAI_TARGET_API_URL).toBe('https://gw.example/v1');

    const before = readFileSync(file, 'utf8');
    saveDeploymentUpstreams({ openai: 'https://user:pw@gw.example/v1' }, port);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });
});

test.skipIf(process.platform === 'win32').each([
  { kind: 'held lock', readyAfter: 3 },
  { kind: 'locked recheck', readyAfter: 3 },
  { kind: 'starting process', readyAfter: 5 },
  { kind: 'new start', readyAfter: 5 },
])(
  'readiness race verifies live upstream after $kind',
  async ({ kind, readyAfter }) => {
    await withHome(async (home) => {
      const previousEnv = snapshotEnv();
      const port = 49139;
      const actual = 'https://actual.example/v1';
      const proxy = spawn(
        'python3',
        [
          '-I',
          '-S',
          '-c',
          'import time; time.sleep(30)',
          'headroom.cli proxy',
          '--port',
          String(port),
          '--openai-api-url',
          actual,
        ],
        { stdio: 'ignore', env: { PATH: previousEnv.PATH } },
      );
      let restoreFetch = (): void => {};
      try {
        await once(proxy, 'spawn');
        const dir = path.join(home, 'bin');
        const detected = path.join(home, 'detected');
        mkdirSync(dir, { recursive: true });
        const condition = kind === 'new start' ? `[ -f "${detected}" ] || exit 1\n` : '';
        writeFileSync(path.join(dir, 'pgrep'), `#!/bin/sh\n${condition}echo ${proxy.pid}\n`, { mode: 0o700 });
        useEnv({
          ...isolatedEnv(home, `${dir}${path.delimiter}${previousEnv.PATH ?? ''}`),
          TERSIO_HEADROOM_PROXY_URL: `http://127.0.0.1:${port}/`,
          TERSIO_HEADROOM_WAIT_MS: '1000',
        });
        if (kind === 'held lock') {
          mkdirSync(process.env.TERSIO_HOME!, { recursive: true });
          writeFileSync(path.join(process.env.TERSIO_HOME!, 'headroom-start.lock'), `${process.pid}:fixture`);
        }
        let calls = 0;
        const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
          calls += 1;
          if (kind === 'new start' && calls >= readyAfter) writeFileSync(detected, '');
          return { ok: calls >= readyAfter } as Response;
        });
        restoreFetch = () => fetch.mockRestore();
        const mismatch = await ensureHeadroomRuntime(path.join(dir, 'missing'), { openai: 'https://other.example/v1' });
        expect(mismatch.ok).toBe(false);
        expect(mismatch.detail).toContain('forwards other upstreams');
        calls = 0;
        rmSync(detected, { force: true });
        const matched = await ensureHeadroomRuntime(path.join(dir, 'missing'), { openai: actual });
        expect(matched.ok, matched.detail).toBe(true);
      } finally {
        restoreFetch();
        proxy.kill('SIGKILL');
        useEnv(previousEnv);
      }
    });
  },
  10_000,
);

test.skipIf(process.platform === 'win32')('a failed process scan cannot start a second proxy', async () => {
  await withHome(async (home) => {
    const previousEnv = snapshotEnv();
    const dir = path.join(home, 'bin');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'pgrep'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });
    useEnv({
      ...isolatedEnv(home, dir),
      TERSIO_HEADROOM_PROXY_URL: 'http://127.0.0.1:1/',
    });
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    try {
      const result = await ensureHeadroomRuntime(path.join(dir, 'headroom'));
      expect(result.ok).toBe(false);
      expect(result.detail).toContain('cannot inspect running headroom proxies safely');
    } finally {
      fetch.mockRestore();
      useEnv(previousEnv);
    }
  });
});

test('a live start lock survives an old timestamp, orphaned reclaimer gates fail closed, and cleanup preserves replacements', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-lock-'));
  const previous = {
    HOME: process.env.HOME,
    TERSIO_HOME: process.env.TERSIO_HOME,
    WAIT: process.env.TERSIO_HEADROOM_WAIT_MS,
    URL: process.env.TERSIO_HEADROOM_PROXY_URL,
  };
  process.env.HOME = home;
  process.env.TERSIO_HOME = path.join(home, '.tersio');
  process.env.TERSIO_HEADROOM_WAIT_MS = '120';
  const lock = path.join(process.env.TERSIO_HOME, 'headroom-start.lock');
  let replaceOwner = false;
  let requests = 0;
  const server = http.createServer((_req, res) => {
    requests += 1;
    let contents = '';
    try {
      contents = readFileSync(lock, 'utf8');
    } catch {
      /* preflight can run before a lock exists */
    }
    if (contents.startsWith(`${process.pid}:`)) {
      if (replaceOwner) {
        writeFileSync(lock, `${process.ppid}:replacement-owner`, 'utf8');
        replaceOwner = false;
      }
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end('{"ready":true}');
      return;
    }
    res.writeHead(503, { connection: 'close' });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  expect(port).toBeGreaterThan(0);
  process.env.TERSIO_HEADROOM_PROXY_URL = `http://127.0.0.1:${port}/`;
  try {
    mkdirSync(path.dirname(lock), { recursive: true });
    const old = new Date(Date.now() - 120_000);

    writeFileSync(lock, String(process.pid), 'utf8');
    utimesSync(lock, old, old);
    const requestsBeforeWait = requests;
    const held = await ensureHeadroomRuntime(process.execPath);
    expect(requests - requestsBeforeWait).toBeGreaterThanOrEqual(3);
    expect(held.ok).toBe(false);
    expect(held.detail).toContain('another tersio process');
    expect(readFileSync(lock, 'utf8')).toBe(String(process.pid));

    const staleOwner = String(Number.MAX_SAFE_INTEGER);
    const reclaim = `${lock}.reclaim`;
    writeFileSync(lock, staleOwner, 'utf8');
    utimesSync(lock, old, old);
    mkdirSync(reclaim);
    writeFileSync(path.join(reclaim, 'owner'), staleOwner, 'utf8');
    utimesSync(reclaim, old, old);
    const gated = await ensureHeadroomRuntime(process.execPath);
    expect(gated.ok).toBe(false);
    expect(gated.detail).toContain(`headroom recovery is blocked by ${reclaim}`);
    expect(readFileSync(lock, 'utf8')).toBe(staleOwner);
    expect(readFileSync(path.join(reclaim, 'owner'), 'utf8')).toBe(staleOwner);
    rmSync(reclaim, { recursive: true, force: true });

    const recovered = await ensureHeadroomRuntime(process.execPath);
    expect(recovered.ok).toBe(true);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(reclaim)).toBe(false);

    replaceOwner = true;
    const replaced = await ensureHeadroomRuntime(process.execPath);
    expect(replaced.ok).toBe(true);
    expect(readFileSync(lock, 'utf8')).toBe(`${process.ppid}:replacement-owner`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const [name, value] of Object.entries(previous)) {
      const key = name === 'WAIT' ? 'TERSIO_HEADROOM_WAIT_MS' : name === 'URL' ? 'TERSIO_HEADROOM_PROXY_URL' : name;
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test.skipIf(process.platform === 'win32')(
  'recovery preserves deployment privacy choices and only starts isolated, telemetry-free proxies',
  async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-headroom-privacy-'));
    const binDir = path.join(home, 'bin');
    const log = path.join(home, 'starts.jsonl');
    const done = path.join(home, 'finished');
    const binary = path.join(binDir, 'headroom');
    const previousEnv = snapshotEnv();
    type Start = { args: string[]; env: Record<string, string> };
    const starts = (): Start[] =>
      existsSync(log)
        ? readFileSync(log, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Start)
        : [];
    let allowReady = true;
    let holding: Promise<unknown[]> | undefined;
    let heldResponse: http.ServerResponse | undefined;
    const server = http.createServer((req, res) => {
      if (req.url === '/held') {
        heldResponse = res;
        server.emit('headroomStubHolding');
        return;
      }
      if (req.url === '/finished') {
        res.end();
        server.emit('headroomStubFinished');
        return;
      }
      res.writeHead(allowReady && starts().some((start) => start.args.includes('older')) ? 200 : 503, {
        connection: 'close',
      });
      res.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      expect(port).toBeGreaterThan(0);
      mkdirSync(binDir, { recursive: true });
      // Process discovery must not inspect or reap the developer's real proxy or workers.
      writeFileSync(path.join(binDir, 'pgrep'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
      writeFileSync(
        binary,
        `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const env = Object.fromEntries(['HEADROOM_TELEMETRY', 'HEADROOM_BEACON', 'DO_NOT_TRACK', 'HEADROOM_COMPRESSION_CACHE_MB', 'OPENAI_TARGET_API_URL', 'PROFILE_ID'].map((name) => [name, process.env[name]]));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, env }) + '\\n');
if (args.includes('--hold')) {
  const http = require('node:http');
  http.get('http://127.0.0.1:${port}/held', response => {
    response.resume();
    response.on('end', () => {
      fs.writeFileSync(${JSON.stringify(done)}, 'finished');
      http.get('http://127.0.0.1:${port}/finished', res => res.resume());
    });
  });
} else process.exit(1);
`,
        { mode: 0o700 },
      );
      useEnv({
        ...isolatedEnv(home, `${binDir}${path.delimiter}${previousEnv.PATH ?? ''}`),
        TERSIO_HEADROOM_WAIT_MS: '120',
        TERSIO_HEADROOM_PROXY_URL: `http://127.0.0.1:${port}/`,
        HEADROOM_TELEMETRY: 'on',
        HEADROOM_BEACON: 'on',
        DO_NOT_TRACK: '0',
      });
      const oldUpstream = 'http://127.0.0.1:3424/v1';
      const requestedUpstream = 'http://127.0.0.1:3425/v1';
      const profiles = ['newer', 'older'].map((profile, index) => {
        const file = path.join(home, '.headroom', 'deploy', profile, 'manifest.json');
        const manifest = {
          profile,
          port,
          updated_at: index === 0 ? '2026-02-01' : '2026-01-01',
          proxy_args: ['--backend', profile, '--telemetry'],
          base_env: {
            PROFILE_ID: profile,
            OPENAI_TARGET_API_URL: oldUpstream,
            HEADROOM_TELEMETRY: 'on',
            HEADROOM_BEACON: 'on',
            DO_NOT_TRACK: '0',
            HEADROOM_COMPRESSION_CACHE_MB: '700',
          },
        };
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify(manifest), 'utf8');
        return { file, manifest };
      });

      // Two stub launches run in sequence before the port answers, so the first start needs a budget
      // that survives a loaded runner. One 120ms poll covered a single spawn and nothing more.
      process.env.TERSIO_HEADROOM_WAIT_MS = '4000';
      const started = await ensureHeadroomRuntime(binary, { openai: requestedUpstream });
      process.env.TERSIO_HEADROOM_WAIT_MS = '120';
      expect(started.ok).toBe(false);
      expect(started.detail).toContain('upstreams could not be inspected');
      expect(starts().map((start) => start.env.PROFILE_ID)).toEqual(['newer', 'older']);
      for (const start of starts()) {
        expect(start.args[0]).toBe('proxy');
        expect(start.args).not.toContain('--telemetry');
        expect(start.args).toContain('--no-telemetry');
        expect(start.args[start.args.indexOf('--openai-api-url') + 1]).toBe(requestedUpstream);
        expect(start.env).toMatchObject({
          HEADROOM_TELEMETRY: 'off',
          HEADROOM_BEACON: 'off',
          DO_NOT_TRACK: '1',
          HEADROOM_COMPRESSION_CACHE_MB: '16',
          OPENAI_TARGET_API_URL: requestedUpstream,
        });
      }
      for (const { file, manifest } of profiles) {
        expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
          ...manifest,
          base_env: { ...manifest.base_env, OPENAI_TARGET_API_URL: requestedUpstream },
          proxy_args: [...manifest.proxy_args, '--openai-api-url', requestedUpstream],
        });
        writeFileSync(file, JSON.stringify(manifest), 'utf8');
      }

      allowReady = false;
      writeFileSync(log, '');
      const failed = await ensureHeadroomRuntime(binary);
      expect(failed.ok).toBe(false);
      expect(failed.detail).toContain('supervisor recovery skipped');
      expect(starts().map((start) => start.env.PROFILE_ID)).toEqual(['newer', 'older']);
      for (const start of starts()) {
        expect(start.args[0]).toBe('proxy');
        expect(start.args).not.toContain('--telemetry');
        expect(start.args[start.args.indexOf('--openai-api-url') + 1]).toBe(oldUpstream);
        expect(start.env.HEADROOM_TELEMETRY).toBe('off');
        expect(start.env.HEADROOM_BEACON).toBe('off');
        expect(start.env.DO_NOT_TRACK).toBe('1');
      }
      for (const { file, manifest } of profiles) expect(readFileSync(file, 'utf8')).toBe(JSON.stringify(manifest));

      const first = profiles[0]!;
      writeFileSync(
        first.file,
        JSON.stringify({ ...first.manifest, proxy_args: [...first.manifest.proxy_args, '--hold'] }),
      );
      writeFileSync(log, '');
      holding = once(server, 'headroomStubHolding', { signal: AbortSignal.timeout(5_000) });
      const waiting = await ensureHeadroomRuntime(binary);
      await holding;
      expect(waiting.ok).toBe(false);
      expect(waiting.detail).toContain('left running');
      expect(starts().map((start) => start.env.PROFILE_ID)).toEqual(['newer']);
      const finished = once(server, 'headroomStubFinished', { signal: AbortSignal.timeout(5_000) });
      heldResponse!.end();
      await finished;
      expect(readFileSync(done, 'utf8')).toBe('finished');
    } finally {
      if (holding) await holding.catch(() => undefined);
      if (heldResponse && !heldResponse.writableEnded) heldResponse.end();
      const closed = once(server, 'close');
      server.close();
      await closed;
      useEnv(previousEnv);
      rmSync(home, { recursive: true, force: true });
    }
  },
  20_000,
);

test.skipIf(process.platform === 'win32')(
  'a session child does not block the proxy start',
  async () => {
    await withHome(async (home) => {
      const previousEnv = snapshotEnv();
      const reservation = http.createServer();
      await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve));
      const port = (reservation.address() as { port: number }).port;
      await new Promise<void>((resolve) => reservation.close(() => resolve()));
      const binDir = path.join(home, 'bin');
      mkdirSync(binDir, { recursive: true });
      // A session child: a real `headroom proxy` on its own port, exactly what an OMP session leaves behind.
      const child = spawn(
        'python3',
        ['-I', '-S', '-c', 'import time; time.sleep(30)', 'headroom.cli proxy', '--port', String(port + 100)],
        { stdio: 'ignore', env: { PATH: previousEnv.PATH } },
      );
      const proxyPidFile = path.join(home, 'proxy.pid');
      const binary = path.join(binDir, 'headroom');
      // `exec` keeps the shell pid, so the pid file names the proxy that must be killed at the end.
      writeFileSync(
        binary,
        `#!/bin/sh
echo $$ > "${proxyPidFile}"
exec python3 -I -S -c '
import http.server, sys
port = int(sys.argv[sys.argv.index("--port") + 1])
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.send_header("content-type", "application/json"); self.end_headers(); self.wfile.write(b"{\\"ok\\": true}")
    def log_message(self, *a): pass
http.server.HTTPServer(("127.0.0.1", port), H).serve_forever()
' "$@"
`,
        { mode: 0o700 },
      );
      try {
        await once(child, 'spawn');
        useEnv({
          ...isolatedEnv(home, `${binDir}${path.delimiter}${previousEnv.PATH ?? ''}`),
          TERSIO_HEADROOM_PROXY_URL: `http://127.0.0.1:${port}/`,
          TERSIO_HEADROOM_WAIT_MS: '6000',
        });
        mkdirSync(process.env.TERSIO_HOME!, { recursive: true });
        mkdirSync(path.join(process.env.TERSIO_HOME!, 'headroom-session-children'), { recursive: true });
        writeFileSync(path.join(process.env.TERSIO_HOME!, 'headroom-session-children', String(child.pid)), '');
        writeFileSync(path.join(binDir, 'pgrep'), `#!/bin/sh\nprintf '%s\\n' ${child.pid}\n`, { mode: 0o700 });
        try {
          const result = await ensureHeadroomRuntime(binary);
          expect(result.ok, result.detail).toBe(true);
        } finally {
          if (existsSync(proxyPidFile)) {
            try {
              process.kill(Number(readFileSync(proxyPidFile, 'utf8').trim()), 'SIGKILL');
            } catch {
              /* already gone */
            }
          }
        }
      } finally {
        child.kill('SIGKILL');
        useEnv(previousEnv);
      }
    });
  },
  30_000,
);

test('a legacy pid file at the registry path is replaced and the new child is listed', () =>
  withHome(() => {
    const home = process.env.TERSIO_HOME!;
    const dir = path.join(home, 'headroom-session-children');
    mkdirSync(home, { recursive: true });
    writeFileSync(dir, '999999\n');
    registerSessionGatewayChild(process.pid);
    expect(statSync(dir).isDirectory()).toBe(true);
    expect(sessionGatewayChildPids()).toEqual([process.pid]);
  }));

/** A process that looks like a Headroom proxy to the registry (`python … headroom.cli proxy`) and sleeps. */
async function proxyLookalike(ignoreTerm = false): Promise<ReturnType<typeof spawn>> {
  const code = `${ignoreTerm ? 'import signal; signal.signal(signal.SIGTERM, signal.SIG_IGN); ' : ''}import sys, time; print('ready', flush=True); time.sleep(120)`;
  const child = spawn('python3', ['-c', code, 'headroom.cli', 'proxy', '--port', '1'], { stdio: ['ignore', 'pipe', 'ignore'] });
  await once(child.stdout!, 'data');
  return child;
}

const exited = (child: ReturnType<typeof spawn>): boolean => child.exitCode !== null || child.signalCode !== null;

function writeEntry(child: number, owner: string): string {
  const dir = path.join(process.env.TERSIO_HOME!, 'headroom-session-children');
  mkdirSync(dir, { recursive: true });
  const entry = path.join(dir, String(child));
  writeFileSync(entry, owner);
  return entry;
}

/** The pid of a process that has already exited: an owner that is certainly gone. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  await once(child, 'exit');
  return child.pid!;
}

test.skipIf(process.platform === 'win32')('reaping waits for an orphaned session child to exit and drops its entry', () =>
  withHome(async () => {
    const child = await proxyLookalike();
    try {
      const entry = writeEntry(child.pid!, String(await deadPid()));
      await reapSessionGatewayOrphans();
      expect(exited(child)).toBe(true);
      expect(existsSync(entry)).toBe(false);
    } finally {
      child.kill('SIGKILL');
    }
  }), 20_000);

test.skipIf(process.platform === 'win32')('an orphan that ignores SIGTERM is killed after the grace period, and stays listed until then', () =>
  withHome(async () => {
    const child = await proxyLookalike(true);
    try {
      const entry = writeEntry(child.pid!, String(await deadPid()));
      expect(sessionGatewayChildPids()).toEqual([child.pid]);
      // The entry is not deleted while the child lives, so a stubborn child is still tracked.
      expect(existsSync(entry)).toBe(true);
      expect(exited(child)).toBe(false);
      await reapSessionGatewayOrphans();
      expect(exited(child)).toBe(true);
      expect(existsSync(entry)).toBe(false);
    } finally {
      child.kill('SIGKILL');
    }
  }), 20_000);

test.skipIf(process.platform !== 'linux')('an owner pid that another process reuses does not keep an orphan alive', () =>
  withHome(async () => {
    const child = await proxyLookalike();
    try {
      // This process is alive, but its start time differs from the one recorded: the real owner is gone.
      const entry = writeEntry(child.pid!, `${process.pid}:1`);
      await reapSessionGatewayOrphans();
      expect(exited(child)).toBe(true);
      expect(existsSync(entry)).toBe(false);
    } finally {
      child.kill('SIGKILL');
    }
  }), 20_000);

test.skipIf(process.platform !== 'linux')('an entry whose pid was reused by a younger process is dropped and nothing is signalled', () =>
  withHome(async () => {
    const child = await proxyLookalike();
    try {
      // A dead owner and a recorded child start time that is not this process's: the pid was reused after registration.
      const entry = writeEntry(child.pid!, `${await deadPid()}\n1`);
      await reapSessionGatewayOrphans();
      expect(exited(child)).toBe(false);
      expect(existsSync(entry)).toBe(false);
    } finally {
      child.kill('SIGKILL');
    }
  }), 20_000);

test.skipIf(process.platform !== 'linux')('registering a child records its own start time beside the owner', () =>
  withHome(async () => {
    const child = await proxyLookalike();
    try {
      registerSessionGatewayChild(child.pid!);
      const [owner = '', start = ''] = readFileSync(path.join(process.env.TERSIO_HOME!, 'headroom-session-children', String(child.pid)), 'utf8').split('\n');
      expect(owner.startsWith(`${process.pid}:`)).toBe(true);
      const stat = readFileSync(`/proc/${child.pid}/stat`, 'utf8');
      expect(start).toBe(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
    } finally {
      child.kill('SIGKILL');
    }
  }));

test.skipIf(process.platform === 'win32')('an entry for a live process that is not a proxy is dropped and the process left running', () =>
  withHome(async () => {
    const child = spawn('sleep', ['60'], { stdio: 'ignore' });
    await once(child, 'spawn');
    try {
      const entry = writeEntry(child.pid!, String(await deadPid()));
      expect(sessionGatewayChildPids()).toEqual([]);
      expect(existsSync(entry)).toBe(false);
      expect(exited(child)).toBe(false);
    } finally {
      child.kill('SIGKILL');
    }
  }));

test.skipIf(process.platform !== 'linux')('a registered child records its owner with a start time', () =>
  withHome(() => {
    registerSessionGatewayChild(process.pid);
    const entry = path.join(process.env.TERSIO_HOME!, 'headroom-session-children', String(process.pid));
    // Line 1: the owner with its start time; line 2: the child's own start time.
    expect(readFileSync(entry, 'utf8')).toMatch(new RegExp(`^${process.pid}:(\\d+)\\n\\1$`));
    expect(sessionGatewayChildPids()).toEqual([process.pid]);
  }));
