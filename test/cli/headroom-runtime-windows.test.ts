import type {ChildProcess} from 'node:child_process';
import {execFileSync, spawn} from 'node:child_process';
import {mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {afterEach, beforeEach, expect, test, vi} from 'vitest';
import {
    ensureHeadroomRuntime,
    headroomProxyPids,
    inspectHeadroomProxyPids,
    liveHeadroomUpstreams,
} from '../../extensions/shared/headroom-runtime.ts';
import {withHome} from '../helpers/env.ts';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    execFileSync: vi.fn<(...args: unknown[]) => string>(),
    spawn: vi.fn<(...args: unknown[]) => ChildProcess>(),
  };
});

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;

beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  vi.spyOn(process, 'kill').mockReturnValue(true);
});

afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

function mockProcesses(pids: () => number[], commandLine: (pid: number) => string): void {
  vi.mocked(execFileSync).mockImplementation(((command: string, args: string[]) => {
    if (command !== 'powershell') throw new Error(`unexpected command: ${command}`);
    const script = args[3]!;
    const match = script.match(/-Filter 'ProcessId = (\d+)'/);
    return match ? commandLine(Number(match[1])) : pids().join('\r\n');
  }) as never);
}

test('Windows inspects PIDs, quoted argv and the effective port without ps', () => {
  const commands: Record<number, string> = {
    31: '"C:\\Program Files\\Headroom\\headroom.exe" "proxy" --port=9900 --port "9911" --openai-api-url "https://old.example/v1" --openai-api-url="https://actual.example/v1" --anthropic-api-url "https://anthropic.example/" --label "not \\"--port=1\\""',
    32: '"C:\\Python\\python.exe" -m headroom.cli proxy --port=9912',
  };
  mockProcesses(
    () => [31, 32],
    (pid) => commands[pid] ?? '',
  );

  expect(inspectHeadroomProxyPids()).toEqual([31, 32]);
  expect(headroomProxyPids(9911)).toEqual([31]);
  expect(headroomProxyPids(9900)).toEqual([]);
  expect(headroomProxyPids(9912)).toEqual([32]);
  expect(liveHeadroomUpstreams(9911)).toEqual({
    openai: 'https://actual.example/v1',
    anthropic: 'https://anthropic.example/',
  });
  expect(vi.mocked(execFileSync).mock.calls.every(([command]) => command === 'powershell')).toBe(true);
});

test('Windows ignores unrelated Python commands mentioning headroom and proxy', () => {
  const commands: Record<number, string> = {
    31: '"C:\\Python\\python.exe" -m other_module --label "headroom proxy" --port=9911',
    32: '"C:\\Headroom\\headroom.exe" inspect --label "proxy" --port=9911',
    33: '"C:\\Python\\python.exe" -m headroom.cli proxy --port=9911',
  };
  mockProcesses(
    () => [31, 32, 33],
    (pid) => commands[pid] ?? '',
  );
  expect(inspectHeadroomProxyPids()).toEqual([33]);
});

test('Windows skips a PID that exited during discovery but refuses an unreadable live process', () => {
  mockProcesses(
    () => [31],
    () => '',
  );
  vi.mocked(process.kill).mockImplementation(() => {
    throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  });
  expect(inspectHeadroomProxyPids()).toEqual([]);
  vi.mocked(process.kill).mockReturnValue(true);
  expect(inspectHeadroomProxyPids()).toBeNull();
});

test('Windows cannot assume a public Anthropic upstream when the process environment is unreadable', () => {
  mockProcesses(
    () => [31],
    () => '"C:\\Headroom\\headroom.exe" proxy --port=9911 --openai-api-url=https://api.openai.com',
  );
  expect(liveHeadroomUpstreams(9911)).toBeNull();
});

test('a live upstream containing credentials cannot be mistaken for its credential-free URL', async () => {
  vi.stubEnv('TERSIO_HEADROOM_PROXY_URL', 'http://127.0.0.1:9911/');
  vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true } as Response);
  mockProcesses(
    () => [31],
    () => '"C:\\Headroom\\headroom.exe" proxy --port=9911 --openai-api-url=https://user:secret@example.com/v1',
  );
  const result = await ensureHeadroomRuntime('unused', { openai: 'https://example.com/v1' });
  expect(result.ok).toBe(false);
  expect(result.detail).toContain('could not be inspected');
});

test('unreadable, malformed or conflicting Windows process information fails closed', () => {
  let second = '';
  mockProcesses(
    () => [31, 32],
    (pid) =>
      pid === 31 ? '"C:\\Headroom\\headroom.exe" proxy --port=9911 --openai-api-url=https://actual.example/v1' : second,
  );
  expect(liveHeadroomUpstreams(9911)).toBeNull();
  second = '"C:\\Headroom\\headroom.exe" proxy --port=9911 --openai-api-url="unterminated';
  expect(liveHeadroomUpstreams(9911)).toBeNull();
  second = '"C:\\Headroom\\headroom.exe" proxy --port=9911 --openai-api-url=https://other.example/v1';
  expect(liveHeadroomUpstreams(9911)).toBeNull();
});

test('a PID changing between port and upstream checks cannot validate another process', async () => {
  vi.stubEnv('TERSIO_HEADROOM_PROXY_URL', 'http://127.0.0.1:9911/');
  vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true } as Response);
  let reads = 0;
  mockProcesses(
    () => [31],
    () => {
      reads += 1;
      return reads <= 2
        ? '"C:\\Headroom\\headroom.exe" proxy --port=9911 --openai-api-url=https://actual.example/v1'
        : '"C:\\Headroom\\headroom.exe" proxy --port=9912 --openai-api-url=https://wanted.example/v1';
    },
  );

  const result = await ensureHeadroomRuntime('unused', { openai: 'https://wanted.example/v1' });
  expect(result.ok).toBe(false);
  expect(result.detail).toContain('forwards other upstreams');
  expect(reads).toBe(2);
});

test('a fresh Windows start accepts its inspected requested upstream', async () => {
  await withHome(async (home) => {
    const previousEnv = process.env;
    process.env = {
      HOME: home,
      USERPROFILE: home,
      TERSIO_HOME: path.join(home, '.tersio'),
      TERSIO_HEADROOM_PROXY_URL: 'http://127.0.0.1:9911/',
      TERSIO_HEADROOM_WAIT_MS: '1000',
    };
    try {
      let checks = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ({ ok: ++checks >= 5 }) as Response);
      let scans = 0;
      mockProcesses(
        () => (++scans === 1 ? [] : [31]),
        () => '"C:\\Headroom\\headroom.exe" proxy --port=9911 --openai-api-url="https://actual.example/v1"',
      );
      vi.mocked(spawn).mockReturnValue({
        on: vi.fn<() => void>(),
        unref: vi.fn<() => void>(),
        exitCode: null,
        signalCode: null,
      } as unknown as ChildProcess);

      const result = await ensureHeadroomRuntime('fixture-headroom.exe', { openai: 'https://actual.example/v1' });
      expect(result.ok, result.detail).toBe(true);
      expect(spawn).toHaveBeenCalledOnce();
    } finally {
      process.env = previousEnv;
    }
  });
}, 10_000);

test('a start names both upstreams', async () => {
  await withHome(async (home) => {
    const previousEnv = process.env;
    process.env = {
      HOME: home,
      USERPROFILE: home,
      TERSIO_HOME: path.join(home, '.tersio'),
      TERSIO_HEADROOM_PROXY_URL: 'http://127.0.0.1:9911/',
      TERSIO_HEADROOM_WAIT_MS: '1000',
    };
    try {
      let checks = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ({ ok: ++checks >= 5 }) as Response);
      let scans = 0;
      mockProcesses(
        () => (++scans === 1 ? [] : [31]),
        () => '"C:\\Headroom\\headroom.exe" proxy --port=9911 --openai-api-url="https://actual.example/v1"',
      );
      vi.mocked(spawn).mockReturnValue({
        on: vi.fn<() => void>(),
        unref: vi.fn<() => void>(),
        exitCode: null,
        signalCode: null,
      } as unknown as ChildProcess);

      await ensureHeadroomRuntime('fixture-headroom.exe', { openai: 'https://actual.example/v1' });
      const args = vi.mocked(spawn).mock.calls[0]![1] as string[];
      expect(args[args.indexOf('--anthropic-api-url') + 1]).toBe('https://api.anthropic.com');
      expect(args).toContain('--anthropic-api-url');
    } finally {
      process.env = previousEnv;
    }
  });
}, 10_000);

test('a secret environment URL is never copied into startup arguments', async () => {
  await withHome(async (home) => {
    const secret = 'https://user:password@example.com/v1?key=secret';
    const previousEnv = process.env;
    process.env = {
      HOME: home,
      USERPROFILE: home,
      TERSIO_HOME: path.join(home, '.tersio'),
      TERSIO_HEADROOM_PROXY_URL: 'http://127.0.0.1:9911/',
      TERSIO_HEADROOM_WAIT_MS: '1000',
      OPENAI_TARGET_API_URL: secret,
    };
    try {
      let checks = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ({ ok: ++checks >= 5 }) as Response);
      mockProcesses(
        () => [],
        () => '',
      );
      vi.mocked(spawn).mockReturnValue({
        on: vi.fn<() => void>(),
        unref: vi.fn<() => void>(),
        exitCode: null,
        signalCode: null,
      } as unknown as ChildProcess);
      const result = await ensureHeadroomRuntime('fixture-headroom.exe');
      expect(result.ok, result.detail).toBe(true);
      const [, args, options] = vi.mocked(spawn).mock.calls[0]!;
      expect(args).not.toContain(secret);
      expect(options?.env?.OPENAI_TARGET_API_URL).toBe(secret);
      expect((await ensureHeadroomRuntime('fixture-headroom.exe', { openai: secret })).ok).toBe(false);
    } finally {
      process.env = previousEnv;
    }
  });
}, 10_000);

test('a saved secret URL is not copied into process arguments, even when a later flag overrides it', async () => {
  await withHome(async (home) => {
    const previousEnv = process.env;
    process.env = {
      HOME: home,
      USERPROFILE: home,
      TERSIO_HOME: path.join(home, '.tersio'),
      TERSIO_HEADROOM_PROXY_URL: 'http://127.0.0.1:9911/',
    };
    try {
      const dir = path.join(home, '.headroom', 'deploy', 'saved');
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, 'manifest.json'),
        JSON.stringify({
          profile: 'saved',
          port: 9911,
          proxy_args: [
            '--openai-api-url=https://user:secret@example.com/v1',
            '--openai-api-url',
            'https://api.openai.com',
          ],
        }),
      );
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
      mockProcesses(
        () => [],
        () => '',
      );
      const result = await ensureHeadroomRuntime('fixture-headroom.exe');
      expect(result.ok).toBe(false);
      expect(result.detail).toContain('cannot be passed in process arguments');
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      process.env = previousEnv;
    }
  });
}, 10_000);

test('a failed post-exit scan cannot start the next deployment', async () => {
  await withHome(async (home) => {
    const previousEnv = process.env;
    process.env = {
      HOME: home,
      USERPROFILE: home,
      TERSIO_HOME: path.join(home, '.tersio'),
      TERSIO_HEADROOM_PROXY_URL: 'http://127.0.0.1:9911/',
      TERSIO_HEADROOM_WAIT_MS: '1',
    };
    try {
      for (const profile of ['first', 'second']) {
        const dir = path.join(home, '.headroom', 'deploy', profile);
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ profile, port: 9911 }));
      }
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
      let scans = 0;
      mockProcesses(
        () => {
          if (++scans === 1) return [];
          throw new Error('process scan unavailable');
        },
        () => '',
      );
      vi.mocked(spawn).mockReturnValue({
        on: vi.fn<() => void>(),
        unref: vi.fn<() => void>(),
        exitCode: 1,
        signalCode: null,
      } as unknown as ChildProcess);

      const result = await ensureHeadroomRuntime('fixture-headroom.exe');
      expect(result.ok).toBe(false);
      expect(result.detail).toContain('cannot inspect running headroom proxies safely');
      expect(spawn).toHaveBeenCalledOnce();
    } finally {
      process.env = previousEnv;
    }
  });
}, 10_000);
