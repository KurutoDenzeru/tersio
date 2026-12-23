import type * as ChildProcessModule from 'node:child_process';
import type {spawn as Spawn} from 'node:child_process';
import {EventEmitter} from 'node:events';
import type * as FsModule from 'node:fs';
import {PassThrough, Writable} from 'node:stream';
import {withResolvers} from '../../extensions/shared/utils.ts';
import type * as UtilsModule from '../../extensions/shared/utils.ts';
import type {httpsDownload as HttpsDownload} from '../../extensions/shared/utils.ts';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, expect, test, vi} from 'vitest';
import type {ExtensionApi} from '../../extensions/shared/types.ts';

const fixture = vi.hoisted(() => ({
  downloadBytes: null as Buffer | null,
  trustedBytes: null as Buffer | null,
  digest: '',
  hashes: 0,
  failMkdirPath: '',
  failCleanupParent: '',
  cleanupBlocked: false,
}));
const spawned = vi.hoisted(() => vi.fn<typeof Spawn>());

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof ChildProcessModule>()),
  spawn: spawned,
}));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof FsModule>();
  return {
    ...fs,
    mkdirSync: new Proxy(fs.mkdirSync, {
      apply(target, thisArg, args) {
        if (args[0] === fixture.failMkdirPath) {
          fixture.failMkdirPath = '';
          throw new Error('injected mkdir failure');
        }
        return Reflect.apply(target, thisArg, args);
      },
    }),
    rmSync: new Proxy(fs.rmSync, {
      apply(target, thisArg, args) {
        if (
          typeof args[0] === 'string' &&
          path.dirname(args[0]) === fixture.failCleanupParent &&
          path.basename(args[0]).startsWith('.download-')
        ) {
          if (!fixture.cleanupBlocked) fixture.failCleanupParent = '';
          throw new Error('injected cleanup failure');
        }
        return Reflect.apply(target, thisArg, args);
      },
    }),
  };
});

// Model the pinned GitHub digest for one known fixture; all other bytes mismatch.
vi.mock('node:crypto', () => ({
  createHash: (algorithm: string) => {
    if (algorithm !== 'sha256') throw new Error(`unexpected hash algorithm: ${algorithm}`);
    const chunks: Buffer[] = [];
    return {
      update(chunk: Buffer) {
        chunks.push(Buffer.from(chunk));
        return this;
      },
      digest() {
        fixture.hashes++;
        const bytes = Buffer.concat(chunks);
        return fixture.trustedBytes && bytes.equals(fixture.trustedBytes) ? fixture.digest : '0'.repeat(64);
      },
    };
  },
}));

vi.mock('../../extensions/shared/utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof UtilsModule>()),
  homeDir: () => process.env.TERSIO_HOME!,
  tersioHome: () => process.env.TERSIO_HOME!,
  httpsDownload: vi.fn<typeof HttpsDownload>(async (_url, dest) => {
    if (!fixture.downloadBytes) throw new Error('unexpected download');
    writeFileSync(dest, fixture.downloadBytes);
  }),
}));

const previous = {
  TERSIO_HOME: process.env.TERSIO_HOME,
  TERSIO_CAVEMAN_MCP: process.env.TERSIO_CAVEMAN_MCP,
  TERSIO_TRIM2: process.env.TERSIO_TRIM2,
};
const cache = () => path.join(tempHome, 'trim2');
const fixtureDigests: Record<string, string> = {
  darwin_amd64: 'b4cdec68107d53ef74364785f7f871be407e98de182602feb2908cca65c86d39',
  darwin_arm64: 'c456e5e14b0ae85ff95b0721d05abfce2187f62d5d2473082db93bb07866b86b',
  linux_amd64: '281f753e9f1e05997306e3a2d3a89a7c598f740c7f25436658a6b7be04ed1fcd',
  linux_arm64: 'f9668ca40c52720ae0d8ff0be228b0442683bf8be3cc74267f54f96aa60a3534',
  win32_amd64: '539b5e42bfd2468ba743f37b8e97007147a3c2146c9e73897690b4a9f33d5d70',
  win32_arm64: '3619fe54f129b57813434b7c8587f3d04958396867be2cf5dc914a409ef6b258',
};
// Mirror platformKey() in trim2-sidecar.ts: no pinned binary exists outside darwin/linux/win32 on x64/arm64.
const fixturePlatformKey = ((): string | null => {
  const os =
    process.platform === 'darwin'
      ? 'darwin'
      : process.platform === 'linux'
        ? 'linux'
        : process.platform === 'win32'
          ? 'win32'
          : null;
  const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'amd64' : null;
  return os && arch ? `${os}_${arch}` : null;
})();
const binarySupported = fixturePlatformKey !== null && fixturePlatformKey in fixtureDigests;
const cacheFile = () =>
  path.join(
    cache(),
    `caveman-mcp-v5.1.0-${fixturePlatformKey ?? 'unknown'}${process.platform === 'win32' ? '.exe' : ''}`,
  );
const fixtureBytes = (): Buffer =>
  process.platform === 'win32'
    ? Buffer.from('MZ trusted fixture')
    : process.platform === 'linux'
      ? Buffer.from([0x7f, 0x45, 0x4c, 0x46, ...Buffer.from('trusted fixture')])
      : Buffer.from([0xcf, 0xfa, 0xed, 0xfe, ...Buffer.from('trusted fixture')]);

let tempHome: string;
let trusted: Buffer;

beforeEach(() => {
  tempHome = mkdtempSync(path.join(tmpdir(), 'tersio-trim2-integrity-'));
  process.env.TERSIO_HOME = tempHome;
  delete process.env.TERSIO_CAVEMAN_MCP;
  delete process.env.TERSIO_TRIM2;
  fixture.trustedBytes = trusted = fixtureBytes();
  fixture.digest = fixturePlatformKey ? fixtureDigests[fixturePlatformKey] : '';
  fixture.downloadBytes = null;
  fixture.hashes = 0;
  fixture.failMkdirPath = '';
  fixture.failCleanupParent = '';
  fixture.cleanupBlocked = false;
  spawned.mockReset();
  vi.resetModules();
});

afterEach(() => {
  vi.useRealTimers();
  if (previous.TERSIO_HOME === undefined) delete process.env.TERSIO_HOME;
  else process.env.TERSIO_HOME = previous.TERSIO_HOME;
  if (previous.TERSIO_CAVEMAN_MCP === undefined) delete process.env.TERSIO_CAVEMAN_MCP;
  else process.env.TERSIO_CAVEMAN_MCP = previous.TERSIO_CAVEMAN_MCP;
  if (previous.TERSIO_TRIM2 === undefined) delete process.env.TERSIO_TRIM2;
  else process.env.TERSIO_TRIM2 = previous.TERSIO_TRIM2;
  rmSync(tempHome, { recursive: true, force: true });
});

// Reload for a fresh module-scoped download promise per test.
const sidecar = () => import('../../extensions/shared/trim2-sidecar.ts');

test('disabled Trim-2 registers recovery without hooks or sidecar and cache activity', async () => {
  const { default: extension } = await import('../../extensions/trim2/index.ts');
  const download = vi.mocked((await import('../../extensions/shared/utils.ts')).httpsDownload);
  download.mockClear();
  const chain = { min() { return this; }, describe() { return this; } };
  const api = {
    zod: { z: { object: (value: unknown) => value, array: () => chain, string: () => ({}) } },
    setLabel: vi.fn<(label: string) => void>(),
    registerTool: vi.fn<NonNullable<ExtensionApi['registerTool']>>(),
    on: vi.fn<ExtensionApi['on']>(),
  };
  for (const hostId of ['pi', 'pig', 'omp'] as const) {
    for (const flag of [undefined, '0', 'false']) {
      if (flag === undefined) delete process.env.TERSIO_TRIM2;
      else process.env.TERSIO_TRIM2 = flag;
      process.env.TERSIO_CAVEMAN_MCP = path.join(tempHome, 'explicit-sidecar');
      extension({ ...api, hostId } as ExtensionApi);
    }
  }
  expect(api.setLabel).not.toHaveBeenCalled();
  expect(api.registerTool).toHaveBeenCalledTimes(9);
  for (const [tool] of api.registerTool.mock.calls) expect(tool.name).toBe('trim2_retrieve');
  extension({ ...api, hostId: 'opencode' } as ExtensionApi);
  expect(api.registerTool).toHaveBeenCalledTimes(10);
  expect(api.on).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
  expect(spawned).not.toHaveBeenCalled();
  expect(readdirSync(tempHome)).toEqual([]);
});

test('host settings and environment override only enable the selected hooks', async () => {
  const { default: extension } = await import('../../extensions/trim2/index.ts');
  writeFileSync(path.join(tempHome, 'settings.json'), JSON.stringify({
    hosts: { pi: { trim2Default: true }, pig: { trim2Default: false }, omp: { trim2Default: false } },
  }));
  const chain = { min() { return this; }, describe() { return this; } };
  const api = {
    zod: { z: { object: (value: unknown) => value, array: () => chain, string: () => ({}) } },
    registerTool: vi.fn<NonNullable<ExtensionApi['registerTool']>>(),
    on: vi.fn<ExtensionApi['on']>(),
  };
  process.env.TERSIO_TRIM2 = '0';
  extension({ ...api, hostId: 'pi' } as ExtensionApi);
  expect(api.on).toHaveBeenCalledTimes(1);
  api.on.mockClear();
  extension({ ...api, hostId: 'pig' } as ExtensionApi);
  extension({ ...api, hostId: 'omp' } as ExtensionApi);
  expect(api.on).not.toHaveBeenCalled();
  process.env.TERSIO_TRIM2 = '1';
  extension({ ...api, hostId: 'omp' } as ExtensionApi);
  expect(api.on).toHaveBeenCalledTimes(1);
  expect(api.registerTool).toHaveBeenCalledTimes(4);
  expect(spawned).not.toHaveBeenCalled();
});

function fakeCodemode(crashOnCall = false, muteCalls = false) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const events = new EventEmitter();
  const writes: string[] = [];
  const proc = Object.assign(events, {
    stdout,
    stderr,
    writes,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    killed: false,
    kill() {
      this.killed = true;
      events.emit('exit', null, 'SIGTERM');
      return true;
    },
    stdin: new Writable({
      write(chunk, _encoding, callback) {
        const raw = chunk.toString();
        writes.push(raw);
        const message = JSON.parse(raw) as {
          id?: number;
          method: string;
          params?: { name?: string };
        };
        if (message.id !== undefined) {
          if (crashOnCall && message.method === 'tools/call') {
            queueMicrotask(() => events.emit('exit', 1, null));
            callback();
            return;
          }
          if (muteCalls && message.method === 'tools/call') {
            callback();
            return;
          }
          const result = message.method === 'initialize'
            ? {}
            : {
              content: [{
                text: message.params?.name === 'codemode_execute'
              ? JSON.stringify({ result: 'trimmed' })
                  : 'recovered'
              }]
            };
          queueMicrotask(() => stdout.write(`${JSON.stringify({ id: message.id, result })}\n`));
        }
        callback();
      },
    }),
  });
  return proc;
}

async function yieldEventLoop(): Promise<void> {
  const {promise, resolve} = withResolvers<void>();
  setImmediate(resolve);
  await promise;
}

async function waitForWrite(
  processes: Array<{writes: string[]}>,
  index: number,
  fragment: string,
): Promise<void> {
  // A deadline, not a loop count: hashing and spawning do real file I/O, which a slow runner takes far more than 200 ticks for.
  // setImmediate on purpose: some tests fake setTimeout, and the immediate queue still lets pending I/O complete between turns.
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (processes[index]?.writes.some((line) => line.includes(fragment))) return;
    await yieldEventLoop();
  }
  throw new Error(`sidecar process ${index} did not receive ${fragment}`);
}

test.skipIf(!binarySupported)('reuses verified running process, then verifies again before restart', async () => {
  mkdirSync(cache(), { recursive: true });
  writeFileSync(cacheFile(), trusted);
  const processes: ReturnType<typeof fakeCodemode>[] = [];
  spawned.mockImplementation(() => {
    const proc = fakeCodemode();
    processes.push(proc);
    return proc as unknown as ReturnType<typeof Spawn>;
  });
  const { trimToolOutput, retrieveTrimmed } = await sidecar();
  const [trimmed, recovered] = await Promise.all([
    trimToolOutput('large original', 'query'),
    retrieveTrimmed('handle'),
  ]);
  expect(trimmed?.text).toBe('trimmed');
  expect(recovered).toBe('recovered');
  expect(spawned).toHaveBeenCalledTimes(1);
  expect(fixture.hashes).toBe(1);

  writeFileSync(cacheFile(), Buffer.concat([trusted, Buffer.from('tampered')]));
  expect(await retrieveTrimmed('handle')).toBe('recovered');
  expect(fixture.hashes).toBe(1);

  processes[0].exitCode = 1;
  expect(await retrieveTrimmed('handle')).toBeNull();
  expect(spawned).toHaveBeenCalledTimes(1);
  expect(fixture.hashes).toBe(2);

  writeFileSync(cacheFile(), trusted);
  expect(await retrieveTrimmed('handle')).toBe('recovered');
  expect(spawned).toHaveBeenCalledTimes(2);
  expect(fixture.hashes).toBe(3);
  processes[0].emit('exit', 1, null);
  expect(await retrieveTrimmed('handle')).toBe('recovered');
  expect(fixture.hashes).toBe(3);
  processes[1].kill();
});

test.skipIf(!binarySupported)('a process crash rejects the call and the next start verifies again', async () => {
  mkdirSync(cache(), { recursive: true });
  writeFileSync(cacheFile(), trusted);
  const processes: ReturnType<typeof fakeCodemode>[] = [];
  spawned.mockImplementation(() => {
    const proc = fakeCodemode(processes.length === 0);
    processes.push(proc);
    return proc as unknown as ReturnType<typeof Spawn>;
  });
  const { retrieveTrimmed } = await sidecar();
  expect(await retrieveTrimmed('handle')).toBeNull();
  expect(await retrieveTrimmed('handle')).toBe('recovered');
  expect(spawned).toHaveBeenCalledTimes(2);
  expect(fixture.hashes).toBe(2);
  processes[1].kill();
});

test.skipIf(!binarySupported)('times out a silent call, terminates the process, and respawns next time', async () => {
  mkdirSync(cache(), { recursive: true });
  writeFileSync(cacheFile(), trusted);
  const processes: ReturnType<typeof fakeCodemode>[] = [];
  spawned.mockImplementation(() => {
    const proc = fakeCodemode(false, processes.length === 0);
    processes.push(proc);
    return proc as unknown as ReturnType<typeof Spawn>;
  });
  const { retrieveTrimmed } = await sidecar();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const first = retrieveTrimmed('handle');
    await waitForWrite(processes, 0, '"method":"tools/call"');
    await vi.advanceTimersByTimeAsync(35_000);
    await expect(first).resolves.toBeNull();
    expect(processes[0].killed).toBe(true);
    expect(await retrieveTrimmed('handle')).toBe('recovered');
    expect(spawned).toHaveBeenCalledTimes(2);
    processes[1].kill();
  } finally {
    vi.useRealTimers();
  }
});

test.skipIf(!binarySupported)('rejects a pending call on stdin error without an uncaught exception and respawns', async () => {
  mkdirSync(cache(), { recursive: true });
  writeFileSync(cacheFile(), trusted);
  const processes: ReturnType<typeof fakeCodemode>[] = [];
  spawned.mockImplementation(() => {
    const proc = fakeCodemode(false, processes.length === 0);
    processes.push(proc);
    return proc as unknown as ReturnType<typeof Spawn>;
  });
  const { retrieveTrimmed } = await sidecar();
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown): void => {
    uncaught.push(error);
  };
  process.on('uncaughtException', onUncaught);
  try {
    const pending = retrieveTrimmed('handle');
    await waitForWrite(processes, 0, '"method":"tools/call"');
    processes[0].stdin.emit('error', new Error('EPIPE'));
    await expect(pending).resolves.toBeNull();
    await yieldEventLoop();
    expect(uncaught).toEqual([]);
    expect(processes[0].killed).toBe(true);
    expect(await retrieveTrimmed('handle')).toBe('recovered');
    expect(spawned).toHaveBeenCalledTimes(2);
    processes[1].kill();
  } finally {
    process.off('uncaughtException', onUncaught);
  }
});

test('explicit binary override is used on startup and restart without hashing', async () => {
  const override = path.join(tempHome, 'explicit-override');
  writeFileSync(override, 'unmanaged executable');
  process.env.TERSIO_CAVEMAN_MCP = override;
  const processes: ReturnType<typeof fakeCodemode>[] = [];
  spawned.mockImplementation(() => {
    const proc = fakeCodemode();
    processes.push(proc);
    return proc as unknown as ReturnType<typeof Spawn>;
  });
  const { retrieveTrimmed } = await sidecar();
  expect(await retrieveTrimmed('handle')).toBe('recovered');
  processes[0].emit('exit', 1, null);
  expect(await retrieveTrimmed('handle')).toBe('recovered');
  expect(spawned).toHaveBeenCalledTimes(2);
  expect(spawned.mock.calls[0][0]).toBe(override);
  expect(spawned.mock.calls[1][0]).toBe(override);
  expect(fixture.hashes).toBe(0);
  processes[1].kill();
});

test('pins the digest set to the upstream binary release version', async () => {
  expect((await sidecar()).TRIM2_PIN).toBe('v5.1.0');
});

test.skipIf(!binarySupported)('accepts a verified cached binary offline', async () => {
  mkdirSync(cache(), { recursive: true });
  writeFileSync(cacheFile(), trusted);
  const { ensureTrim2Binary } = await sidecar();
  expect(await ensureTrim2Binary()).toBe(cacheFile());
  expect(vi.mocked((await import('../../extensions/shared/utils.ts')).httpsDownload)).not.toHaveBeenCalled();
});

test.skipIf(!binarySupported)('preserves a tampered cached binary when replacement download fails verification', async () => {
  mkdirSync(cache(), { recursive: true });
  const binary = cacheFile();
  const tampered = Buffer.from(trusted);
  tampered[tampered.length - 1] ^= 1;
  writeFileSync(binary, tampered);
  const sentinel = path.join(cache(), 'keep-me');
  writeFileSync(sentinel, 'keep');
  fixture.downloadBytes = Buffer.from('not the pinned binary');
  const { ensureTrim2Binary } = await sidecar();

  expect(await ensureTrim2Binary()).toBeNull();
  expect(readFileSync(binary)).toEqual(tampered);
  expect(readFileSync(sentinel, 'utf8')).toBe('keep');
  expect(spawned).not.toHaveBeenCalled();
});

test.skipIf(!binarySupported)('replaces a tampered cached binary after verifying its replacement', async () => {
  mkdirSync(cache(), { recursive: true });
  const binary = cacheFile();
  const tampered = Buffer.from(trusted);
  tampered[tampered.length - 1] ^= 1;
  writeFileSync(binary, tampered);
  const sentinel = path.join(cache(), 'keep-me');
  writeFileSync(sentinel, 'keep');
  fixture.downloadBytes = trusted;
  const { ensureTrim2Binary } = await sidecar();

  expect(await ensureTrim2Binary()).toBe(binary);
  expect(readFileSync(binary)).toEqual(trusted);
  expect(readFileSync(sentinel, 'utf8')).toBe('keep');
});

test.skipIf(!binarySupported)('verifies downloaded bytes before installing them', async () => {
  fixture.downloadBytes = trusted;
  const { ensureTrim2Binary } = await sidecar();
  expect(await ensureTrim2Binary()).toBe(cacheFile());
  expect(readFileSync(cacheFile())).toEqual(trusted);
  expect(readdirSync(cache()).some((name) => name.startsWith('.download-'))).toBe(false);
});

test.skipIf(!binarySupported)('retries concurrent requests after a synchronous setup failure', async () => {
  fixture.downloadBytes = trusted;
  fixture.failMkdirPath = cache();
  const download = vi.mocked((await import('../../extensions/shared/utils.ts')).httpsDownload);
  download.mockClear();
  const { ensureTrim2Binary } = await sidecar();

  expect(await Promise.all([ensureTrim2Binary(), ensureTrim2Binary()])).toEqual([null, null]);
  expect(download).not.toHaveBeenCalled();
  expect(await Promise.all([ensureTrim2Binary(), ensureTrim2Binary()])).toEqual([cacheFile(), cacheFile()]);
  expect(download).toHaveBeenCalledTimes(1);
  expect(readFileSync(cacheFile())).toEqual(trusted);
});

test.skipIf(!binarySupported)('retries after cleanup fails without deleting unrelated cache files', async () => {
  mkdirSync(cache(), { recursive: true });
  const sentinel = path.join(cache(), 'keep-me');
  writeFileSync(sentinel, 'keep');
  fixture.downloadBytes = Buffer.from('tampered');
  fixture.failCleanupParent = cache();
  const download = vi.mocked((await import('../../extensions/shared/utils.ts')).httpsDownload);
  download.mockClear();
  const { ensureTrim2Binary } = await sidecar();

  expect(await Promise.all([ensureTrim2Binary(), ensureTrim2Binary()])).toEqual([null, null]);
  expect(download).toHaveBeenCalledTimes(1);
  expect(readFileSync(sentinel, 'utf8')).toBe('keep');
  expect(readdirSync(cache()).some((name) => name.startsWith('.download-'))).toBe(true);

  fixture.downloadBytes = trusted;
  expect(await Promise.all([ensureTrim2Binary(), ensureTrim2Binary()])).toEqual([cacheFile(), cacheFile()]);
  expect(download).toHaveBeenCalledTimes(2);
  expect(readFileSync(cacheFile())).toEqual(trusted);
  expect(readFileSync(sentinel, 'utf8')).toBe('keep');
});

test.skipIf(!binarySupported)('bounds failed cleanup retries and recovers after access returns', async () => {
  mkdirSync(cache(), { recursive: true });
  const sentinel = path.join(cache(), 'keep-me');
  writeFileSync(sentinel, 'keep');
  fixture.downloadBytes = Buffer.from('tampered');
  fixture.failCleanupParent = cache();
  fixture.cleanupBlocked = true;
  const download = vi.mocked((await import('../../extensions/shared/utils.ts')).httpsDownload);
  download.mockClear();
  const { ensureTrim2Binary } = await sidecar();

  expect(await ensureTrim2Binary()).toBeNull();
  const leftovers = readdirSync(cache()).filter((name) => name.startsWith('.download-'));
  expect(leftovers).toHaveLength(1);
  for (let i = 0; i < 3; i++) expect(await ensureTrim2Binary()).toBeNull();
  expect(download).toHaveBeenCalledTimes(1);
  expect(readdirSync(cache()).filter((name) => name.startsWith('.download-'))).toEqual(leftovers);

  writeFileSync(cacheFile(), trusted);
  expect(await ensureTrim2Binary()).toBe(cacheFile());
  rmSync(cacheFile());
  fixture.cleanupBlocked = false;
  fixture.failCleanupParent = '';
  fixture.downloadBytes = trusted;
  expect(await ensureTrim2Binary()).toBe(cacheFile());
  expect(download).toHaveBeenCalledTimes(2);
  expect(readdirSync(cache()).filter((name) => name.startsWith('.download-'))).toEqual([]);
  expect(readFileSync(sentinel, 'utf8')).toBe('keep');
});

test.skipIf(!binarySupported)('rejects a tampered download and preserves unrelated cache files', async () => {
  const tampered = Buffer.from(trusted);
  tampered[tampered.length - 1] ^= 1;
  fixture.downloadBytes = tampered;
  mkdirSync(cache(), { recursive: true });
  const sentinel = path.join(cache(), 'keep-me');
  writeFileSync(sentinel, 'keep');
  const { ensureTrim2Binary } = await sidecar();
  expect(await ensureTrim2Binary()).toBeNull();
  expect(existsSync(cacheFile())).toBe(false);
  expect(readFileSync(sentinel, 'utf8')).toBe('keep');
  expect(readdirSync(cache()).some((name) => name.startsWith('.download-'))).toBe(false);
});

test('keeps the explicit existing executable override unchanged', async () => {
  const override = path.join(tempHome, 'explicit-override');
  writeFileSync(override, 'unmanaged executable');
  process.env.TERSIO_CAVEMAN_MCP = override;
  const { ensureTrim2Binary } = await sidecar();
  expect(await ensureTrim2Binary()).toBe(override);
});
