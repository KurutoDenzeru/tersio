import type * as ChildProcessModule from 'node:child_process';
import type {spawn as Spawn} from 'node:child_process';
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
}));
const spawned = vi.hoisted(() => vi.fn<typeof Spawn>());

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof ChildProcessModule>()),
  spawn: spawned,
}));

// Model the pinned GitHub digest for one known fixture; all other bytes mismatch.
vi.mock('node:crypto', () => ({
  createHash: () => {
    const chunks: Buffer[] = [];
    return {
      update(chunk: Buffer) {
        chunks.push(Buffer.from(chunk));
        return this;
      },
      digest() {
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
const cacheFile = () =>
  path.join(
    cache(),
    `caveman-mcp-v5.1.0-${process.platform}_${process.arch === 'arm64' ? 'arm64' : 'amd64'}${process.platform === 'win32' ? '.exe' : ''}`,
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
  fixture.digest = fixtureDigests[`${process.platform}_${process.arch === 'arm64' ? 'arm64' : 'amd64'}`] ?? '';
  fixture.downloadBytes = null;
  spawned.mockClear();
  vi.resetModules();
});

afterEach(() => {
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

test('disabled Trim-2 registers nothing and does not touch the sidecar or cache', async () => {
  const { default: extension } = await import('../../extensions/trim2/index.ts');
  const download = vi.mocked((await import('../../extensions/shared/utils.ts')).httpsDownload);
  download.mockClear();
  const api = {
    setLabel: vi.fn<(label: string) => void>(),
    registerTool: vi.fn<NonNullable<ExtensionApi['registerTool']>>(),
    on: vi.fn<ExtensionApi['on']>(),
  };
  for (const hostId of ['pi', 'omp'] as const) {
    for (const flag of [undefined, '0', 'false']) {
      if (flag === undefined) delete process.env.TERSIO_TRIM2;
      else process.env.TERSIO_TRIM2 = flag;
      process.env.TERSIO_CAVEMAN_MCP = path.join(tempHome, 'explicit-sidecar');
      extension({ ...api, hostId } as ExtensionApi);
    }
  }
  expect(api.setLabel).not.toHaveBeenCalled();
  expect(api.registerTool).not.toHaveBeenCalled();
  expect(api.on).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
  expect(spawned).not.toHaveBeenCalled();
  expect(readdirSync(tempHome)).toEqual([]);
});

test('pins the digest set to the upstream binary release version', async () => {
  expect((await sidecar()).TRIM2_PIN).toBe('v5.1.0');
});

test('accepts a verified cached binary offline', async () => {
  mkdirSync(cache(), { recursive: true });
  writeFileSync(cacheFile(), trusted);
  const { ensureTrim2Binary } = await sidecar();
  expect(await ensureTrim2Binary()).toBe(cacheFile());
  expect(vi.mocked((await import('../../extensions/shared/utils.ts')).httpsDownload)).not.toHaveBeenCalled();
});

test('rejects a tampered cached binary without execution or collateral deletion', async () => {
  mkdirSync(cache(), { recursive: true });
  const binary = cacheFile();
  const tampered = Buffer.from(trusted);
  tampered[tampered.length - 1] ^= 1;
  writeFileSync(binary, tampered);
  const sentinel = path.join(cache(), 'keep-me');
  writeFileSync(sentinel, 'keep');
  const { ensureTrim2Binary, trimToolOutput } = await sidecar();
  expect(await ensureTrim2Binary()).toBeNull();
  expect(await trimToolOutput('text', 'query')).toBeNull();
  expect(spawned).not.toHaveBeenCalled();
  expect(readFileSync(binary)).toEqual(tampered);
  expect(readFileSync(sentinel, 'utf8')).toBe('keep');
});

test('verifies downloaded bytes before installing them', async () => {
  fixture.downloadBytes = trusted;
  const { ensureTrim2Binary } = await sidecar();
  expect(await ensureTrim2Binary()).toBe(cacheFile());
  expect(readFileSync(cacheFile())).toEqual(trusted);
  expect(readdirSync(cache()).some((name) => name.startsWith('.download-'))).toBe(false);
});

test('rejects a tampered download and preserves unrelated cache files', async () => {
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
