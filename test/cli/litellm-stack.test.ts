import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { withHome } from '../helpers/env.ts';
import { runLitellm } from '../../cli/litellm.ts';
import {
  argvIs,
  gatewayConfigTemplate,
  gatewayStateFile,
  litellmGatewaySettings,
  readGatewayState,
  startStack,
  stopStack,
  validateGatewayConfig,
} from '../../extensions/shared/litellm-runtime.ts';
import { readLitellmCompression, saveLitellmCompression, saveLitellmGatewayEnabled } from '../../extensions/shared/plugin-settings.ts';

const COMPRESSOR = 8792;

function writeConfig(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, 'utf8');
}

async function quietly(run: () => Promise<void>): Promise<{ out: string[]; err: string[]; code: number | undefined }> {
  const out: string[] = [];
  const err: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.join(' '));
  });
  const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    err.push(args.join(' '));
  });
  const previous = process.exitCode;
  process.exitCode = undefined;
  try {
    await run();
    return { out, err, code: process.exitCode };
  } finally {
    log.mockRestore();
    error.mockRestore();
    process.exitCode = previous;
  }
}

test('the template is valid, and each unsafe key is refused by name', () => {
  const template = gatewayConfigTemplate(COMPRESSOR);
  expect(validateGatewayConfig(template, COMPRESSOR)).toEqual([]);
  expect(validateGatewayConfig(template, 9999)).toEqual([expect.stringContaining('api_base: http://127.0.0.1:8792')]);
  expect(validateGatewayConfig(template.replace('ccr_retrieval: false', 'ccr_retrieval: true'), COMPRESSOR)).toEqual([
    expect.stringContaining('ccr_retrieval: true'),
  ]);
  expect(
    validateGatewayConfig(
      template.replace('unreachable_fallback: fail_closed', 'unreachable_fallback: fail_open'),
      COMPRESSOR,
    ),
  ).toEqual([expect.stringContaining('unreachable_fallback: fail_open')]);
  expect(validateGatewayConfig(template.replace('      ccr_retrieval: false\n', ''), COMPRESSOR)).toEqual([
    expect.stringContaining('ccr_retrieval: missing'),
  ]);
  const noGuardrail = template.slice(template.indexOf('general_settings:'));
  expect(validateGatewayConfig(noGuardrail, COMPRESSOR)).toEqual([expect.stringContaining('guardrail: headroom')]);
});

test('a recorded pid is trusted only when its command line carries the recorded port and tool', () => {
  expect(argvIs('headroom proxy --host 127.0.0.1 --port 8792 --mode cache', 8792, 'headroom')).toBe(true);
  expect(argvIs('headroom proxy --port=8792', 8792, 'headroom')).toBe(true);
  expect(argvIs('headroom proxy --port 87920', 8792, 'headroom')).toBe(false);
  expect(argvIs('unrelated --port 4000', 8792, 'headroom')).toBe(false);
  // A recycled pid whose unrelated command mentions the port is not ours to signal.
  expect(argvIs('vim --port 8792', 8792, 'headroom')).toBe(false);
  expect(argvIs(null, 8792, 'headroom')).toBe(false);
});

test('a start or stop holds a lock, so two runs cannot both claim the ports', async () => {
  await withHome(async () => {
    // A live holder — another `tersio litellm` — keeps the lock; a stale one must not. The pid
    // alone is not the evidence: a recycled pid belongs to whatever process got it next. `enable`
    // holds the same lock through startStack, so it must count as a holder too.
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 'litellm', 'enable'], {
      stdio: 'ignore',
    });
    try {
      mkdirSync(path.dirname(gatewayStateFile()), { recursive: true });
      writeFileSync(path.join(path.dirname(gatewayStateFile()), 'stack.lock'), String(holder.pid));
      const refused = await startStack();
      expect(refused.ok).toBe(false);
      expect(refused.detail).toContain('another tersio litellm');
      expect((await stopStack()).ok).toBe(false);
    } finally {
      holder.kill('SIGKILL');
    }
  });
});

test('a lock whose pid was reused by an unrelated process does not block forever', async () => {
  await withHome(async () => {
    // The holder is alive but is not a `tersio litellm start|stop`: the lock is stale.
    const unrelated = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    try {
      mkdirSync(path.dirname(gatewayStateFile()), { recursive: true });
      writeFileSync(path.join(path.dirname(gatewayStateFile()), 'stack.lock'), String(unrelated.pid));
      // The lock is not the refusal: the missing config is.
      const result = await startStack();
      expect(result.ok).toBe(false);
      expect(result.detail).toContain('tersio litellm init');
    } finally {
      unrelated.kill('SIGKILL');
    }
  });
});

test('a stale lock from a dead start does not block the next one', async () => {
  await withHome(async () => {
    const child = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
    await new Promise((resolve) => child.once('exit', resolve));
    mkdirSync(path.dirname(gatewayStateFile()), { recursive: true });
    writeFileSync(path.join(path.dirname(gatewayStateFile()), 'stack.lock'), String(child.pid));
    // The lock is not the refusal: the missing config is.
    const result = await startStack();
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('tersio litellm init');
  });
});

test('a staged lock left by a killed run does not wedge the next one', async () => {
  await withHome(async () => {
    // A SIGKILL can leave the staged file behind. Its name carries a token, so this pre-fix fixed
    // name is the one a revert to a shared name would create: it must never block a new run.
    mkdirSync(path.dirname(gatewayStateFile()), { recursive: true });
    writeFileSync(path.join(path.dirname(gatewayStateFile()), `stack.lock.${process.pid}.staged`), 'x');
    // The staged file is not the refusal: the missing config is.
    const result = await startStack();
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('tersio litellm init');
  });
});

test('an unreadable lock file is reclaimed instead of blocking every run', async () => {
  await withHome(async () => {
    const file = path.join(path.dirname(gatewayStateFile()), 'stack.lock');
    mkdirSync(path.dirname(file), { recursive: true });
    // Empty and garbage locks have no owner: a comparison against '0' would restore them forever.
    for (const content of ['', 'not-a-pid']) {
      writeFileSync(file, content);
      const result = await startStack();
      expect(result.ok).toBe(false);
      expect(result.detail).toContain('tersio litellm init');
      expect(existsSync(file), 'the reclaimed lock is released').toBe(false);
    }
  });
});

test('a start without a config refuses before spawning anything', async () => {
  await withHome(async (home) => {
    const result = await startStack();
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('tersio litellm init');
    expect(readGatewayState()).toBeNull();
    expect(gatewayStateFile().startsWith(home)).toBe(true);
  });
});

test('a start with an invalid config names the offending key and records nothing', async () => {
  await withHome(async () => {
    const settings = litellmGatewaySettings();
    writeConfig(settings.configFile, gatewayConfigTemplate(COMPRESSOR).replace('fail_closed', 'fail_open'));
    const result = await startStack();
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('unreachable_fallback: fail_open');
    expect(readGatewayState()).toBeNull();
  });
});

test('stop refuses a pid it cannot prove, and keeps the state file', async () => {
  await withHome(async () => {
    // A disposable child, never the runner: if the argv guard regressed, this test must not kill vitest.
    const commander = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    const compressor = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    try {
      recordState({ pid: commander.pid!, port: 4000 }, { pid: compressor.pid!, port: COMPRESSOR });
      const stopped = await stopStack();
      expect(stopped.ok).toBe(false);
      expect(stopped.detail).toContain('is not the process recorded');
      expect(readGatewayState()).not.toBeNull();
    } finally {
      commander.kill('SIGKILL');
      compressor.kill('SIGKILL');
    }
  });
});

function recordState(gateway: { pid: number; port: number }, compressor: { pid: number; port: number }): void {
  mkdirSync(path.dirname(gatewayStateFile()), { recursive: true });
  writeFileSync(
    gatewayStateFile(),
    JSON.stringify({ startedAt: new Date().toISOString(), config: 'x', gateway, compressor }),
    'utf8',
  );
}

test('a recorded pid that already exited counts as stopped and clears the state file', async () => {
  await withHome(async () => {
    const child = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
    await new Promise((resolve) => child.once('exit', resolve));
    recordState({ pid: child.pid!, port: 4000 }, { pid: child.pid!, port: COMPRESSOR });
    const stopped = await stopStack();
    expect(stopped.ok).toBe(true);
    expect(stopped.detail).toContain('already gone');
    expect(readGatewayState()).toBeNull();
  });
});

test('a live pid with the wrong command line still refuses, even beside a dead one', async () => {
  await withHome(async () => {
    const child = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
    await new Promise((resolve) => child.once('exit', resolve));
    recordState({ pid: process.pid, port: 4000 }, { pid: child.pid!, port: COMPRESSOR });
    const stopped = await stopStack();
    expect(stopped.ok).toBe(false);
    expect(stopped.detail).toContain('is not the process recorded');
    expect(readGatewayState()).not.toBeNull();
  });
});

test('stop with no recorded stack is a no-op', async () => {
  await withHome(async () => {
    const stopped = await stopStack();
    expect(stopped).toEqual({ ok: true, detail: 'no managed gateway is recorded; nothing to stop' });
  });
});

test('init writes a private template once and never overwrites an edited config', async () => {
  await withHome(async () => {
    const settings = litellmGatewaySettings();
    const first = await quietly(() => runLitellm(['init']));
    expect(first.err).toEqual([]);
    expect(validateGatewayConfig(readFileSync(settings.configFile, 'utf8'), settings.compressorPort)).toEqual([]);
    // Windows has no POSIX mode bits, so the private-file promise is only checkable where they exist.
    if (process.platform !== 'win32') expect(statSync(settings.configFile).mode & 0o777).toBe(0o600);

    writeFileSync(settings.configFile, 'model_list: []\n', 'utf8');
    const second = await quietly(() => runLitellm(['init']));
    expect(second.out.join('\n')).toContain('already exists');
    expect(readFileSync(settings.configFile, 'utf8')).toBe('model_list: []\n');
  });
});

test('enable refuses while the policy is local, so the same request is never compressed twice', async () => {
  await withHome(async () => {
    const { err, code } = await quietly(() => runLitellm(['enable']));
    expect(err.join('\n')).toContain('tersio litellm policy gateway');
    expect(code).toBe(1);
    expect(readGatewayState()).toBeNull();
  });
});

test('disable with nothing running proceeds, and warns that the gateway policy still fails closed', async () => {
  await withHome(async () => {
    saveLitellmCompression('omp', 'gateway');
    saveLitellmGatewayEnabled(true);
    const { out, code } = await quietly(() => runLitellm(['disable']));
    expect(code).toBeUndefined();
    // The warning names the recovery command the policy step actually accepts.
    expect(out.join('\n')).toContain('tersio litellm policy local --host omp');
    expect(readLitellmCompression('omp')).toBe('gateway');
    expect(litellmGatewaySettings().enabled).toBe(false);
  });
});

test('status names the policy, the stack state and the config verdict', async () => {
  await withHome(async () => {
    await quietly(() => runLitellm(['policy', 'gateway', '--host', 'omp']));
    const missing = await quietly(() => runLitellm(['status', '--host', 'omp']));
    expect(missing.out.join('\n')).toContain('LiteLLM compression policy for omp: gateway');
    expect(missing.out.join('\n')).toContain('config missing');

    await quietly(() => runLitellm(['init']));
    const ready = await quietly(() => runLitellm(['status', '--host', 'omp']));
    const text = ready.out.join('\n');
    expect(text).toContain('Managed gateway: disabled');
    expect(text).toContain('(valid)');
    // The policy decides what a stopped stack means, so status names the consequence.
    expect(text).toContain('litellm models fail closed until a gateway answers');
  });
});

test('the guardrail must be selected and must run before the call', async () => {
  await withHome(async () => {
    const settings = litellmGatewaySettings();
    // The shipped template is the reference shape: no problem may be reported for it.
    writeConfig(settings.configFile, gatewayConfigTemplate(settings.compressorPort));
    expect(validateGatewayConfig(readFileSync(settings.configFile, 'utf8'), settings.compressorPort)).toEqual([]);
    // Quoting is valid YAML and must not read as a missing guardrail.
    writeConfig(
      settings.configFile,
      gatewayConfigTemplate(settings.compressorPort).replace('guardrail: headroom', 'guardrail: "headroom"'),
    );
    expect(validateGatewayConfig(readFileSync(settings.configFile, 'utf8'), settings.compressorPort)).toEqual([]);

    for (const [from, to, expected] of [
      ['mode: pre_call', 'mode: post_call', 'mode: post_call'],
      ['default_on: true', 'default_on: false', 'default_on: false'],
      ['default_on: true', '', 'default_on: missing'],
    ] as const) {
      writeConfig(settings.configFile, gatewayConfigTemplate(settings.compressorPort).replace(from, to));
      const problems = validateGatewayConfig(readFileSync(settings.configFile, 'utf8'), settings.compressorPort);
      expect(problems.join('; '), `replacing ${from}`).toContain(expected);
    }
  });
});

test('a port someone else holds names the command that moves it', async () => {
  await withHome(async (home) => {
    // Hold the port ourselves so the refusal is deterministic.
    const held = net.createServer();
    await new Promise<void>((resolve) => held.listen(0, '127.0.0.1', resolve));
    const { port } = held.address() as net.AddressInfo;
    try {
      mkdirSync(path.join(home, '.tersio'), { recursive: true });
      writeFileSync(path.join(home, '.tersio', 'settings.json'), JSON.stringify({ litellmGatewayPort: port }));
      const settings = litellmGatewaySettings();
      expect(settings.port).toBe(port);
      writeConfig(settings.configFile, gatewayConfigTemplate(settings.compressorPort));

      const result = await startStack();
      expect(result.ok).toBe(false);
      expect(result.detail).toContain(`port ${port} is already in use`);
      // The advice must be a command that exists: this module is where the ports are written.
      expect(result.detail).toContain('tersio litellm set litellmGatewayPort');
    } finally {
      await new Promise<void>((resolve) => held.close(() => resolve()));
    }
  });
});

test.skipIf(process.platform === 'win32')('start, status and stop run against real loopback processes', async () => {
  await withHome(async (home) => {
    // The fakes answer every path with 200: the readiness probes only need a listener on --port.
    const bin = path.join(home, 'bin');
    mkdirSync(bin, { recursive: true });
    const fake = (name: string): string => {
      const file = path.join(bin, name);
      writeFileSync(
        file,
        `#!/usr/bin/env node
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
require('node:http').createServer((_req, res) => { res.writeHead(200); res.end('ok'); }).listen(port, '127.0.0.1');
`,
        'utf8',
      );
      chmodSync(file, 0o755);
      return file;
    };
    const freePort = (): Promise<number> =>
      new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const { port } = server.address() as net.AddressInfo;
          server.close(() => resolve(port));
        });
      });
    const gatewayPort = await freePort();
    let compressorPort = await freePort();
    while (compressorPort === gatewayPort) compressorPort = await freePort();
    mkdirSync(path.join(home, '.tersio'), { recursive: true });
    writeFileSync(
      path.join(home, '.tersio', 'settings.json'),
      JSON.stringify({ litellmGatewayPort: gatewayPort, litellmCompressorPort: compressorPort }),
      'utf8',
    );
    const settings = litellmGatewaySettings();
    writeConfig(settings.configFile, gatewayConfigTemplate(compressorPort));

    // The gateway is `uv tool run ... litellm`; faking uv keeps a real proxy out of the test.
    fake('uv');
    const previous = { bin: process.env.TERSIO_HEADROOM_BIN, path: process.env.PATH };
    process.env.TERSIO_HEADROOM_BIN = fake('headroom');
    process.env.PATH = `${bin}${path.delimiter}${previous.path ?? ''}`;
    try {
      const started = await startStack();
      expect(started.ok, started.detail).toBe(true);
      const state = readGatewayState();
      expect(state?.gateway.port).toBe(gatewayPort);
      expect(state?.compressor.port).toBe(compressorPort);

      // A recorded pid is not a running stack: only the probes prove both fakes serve.
      const status = await quietly(() => runLitellm(['status']));
      const text = status.out.join('\n');
      expect(text).toContain(`gateway up on 127.0.0.1:${gatewayPort}`);
      expect(text).toContain(`compressor up on 127.0.0.1:${compressorPort}`);

      // Starting twice must not spawn a second pair.
      const again = await startStack();
      expect(again.ok, again.detail).toBe(true);
      expect(again.detail).toContain('already running');

      const pids = [state!.gateway.pid, state!.compressor.pid];
      // A crashed compressor leaves half a stack, which `start` cannot take: status must say so.
      process.kill(state!.compressor.pid, 'SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 300));
      const half = await quietly(() => runLitellm(['status']));
      expect(half.out.join('\n')).toContain('tersio litellm stop && tersio litellm start');

      const stopped = await stopStack();
      expect(stopped.ok, stopped.detail).toBe(true);
      expect(readGatewayState()).toBeNull();
      for (const pid of pids) expect(() => process.kill(pid, 0), `pid ${pid} must be gone`).toThrow(/kill ESRCH/);

      // The proxy is the transport for litellm/... models: a policy change away from gateway must
      // refuse while it answers, rather than cut callers off or leave the guardrail compressing.
      saveLitellmCompression('omp', 'gateway');
      saveLitellmGatewayEnabled(true);
      expect((await startStack()).ok).toBe(true);
      const flipped = await quietly(() => runLitellm(['policy', 'local', '--host', 'omp']));
      expect(flipped.code).toBe(1);
      expect(flipped.err.join('\n')).toContain('stopping it would cut off litellm models');
      expect(readLitellmCompression('omp')).toBe('gateway');
      // The documented order: stop, then change the policy.
      expect((await stopStack()).ok).toBe(true);
      const after = await quietly(() => runLitellm(['policy', 'local', '--host', 'omp']));
      expect(after.code).toBeUndefined();
      expect(readLitellmCompression('omp')).toBe('local');
    } finally {
      await stopStack();
      if (previous.bin === undefined) delete process.env.TERSIO_HEADROOM_BIN;
      else process.env.TERSIO_HEADROOM_BIN = previous.bin;
      if (previous.path === undefined) delete process.env.PATH;
      else process.env.PATH = previous.path;
    }
  });
}, 30000);
