// tokenfold as a Tersio bundle: one native archive per platform, downloaded once per machine,
// checksum-verified, smoke-tested, and kept under TERSIO_HOME. No Python and no user install.
import { createHash } from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { shimCommand, tersioHome } from '../shared/utils.ts';

const execFile = promisify(execFileCallback);
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
export const TOKENFOLD_REPO = 'snchimata/tokenfold';
/** The release this Tersio version ships. Upstream moves; the pin keeps the proxy flags and receipts stable. */
export const TOKENFOLD_PIN = '0.7.0';
const DOWNLOAD_TIMEOUT_MS = 300_000;
const SMOKE_TIMEOUT_MS = 30_000;
const BINARY_NAME = process.platform === 'win32' ? 'tokenfold.exe' : 'tokenfold';
const PROXY_NAME = process.platform === 'win32' ? 'tokenfold-proxy.exe' : 'tokenfold-proxy';

/** The release archive for a platform and architecture, or null when upstream ships none. */
export function tokenfoldAsset(platform: string, arch: string): string | null {
  const targets: Record<string, string> = {
    'darwin-arm64': 'tokenfold-aarch64-apple-darwin.tar.gz',
    'darwin-x64': 'tokenfold-x86_64-apple-darwin.tar.gz',
    'linux-arm64': 'tokenfold-aarch64-unknown-linux-musl.tar.gz',
    'linux-x64': 'tokenfold-x86_64-unknown-linux-musl.tar.gz',
    'win32-x64': 'tokenfold-x86_64-pc-windows-msvc.tar.gz',
  };
  return targets[`${platform}-${arch}`] ?? null;
}

/** The SHA256SUMS asset as a name-to-hash map: `<hex>  <file>` per line. */
export function parseSha256Sums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = line.trim().match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
    if (match) sums.set(match[2].trim(), match[1].toLowerCase());
  }
  return sums;
}

/** The folder Tersio installs tokenfold bundles into, one per platform and version. */
export function tokenfoldBundleRoot(): string {
  return path.join(tersioHome(), 'tokenfold', 'bundles');
}

function bundleDir(target: string, version: string): string {
  return path.join(tokenfoldBundleRoot(), `${target}-${version}`);
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** The numeric version parts of a bundle folder name. */
function bundleVersionParts(dir: string): number[] {
  return (
    path
      .basename(dir)
      .split('-')
      .pop()
      ?.split('.')
      .map((part) => Number(part) || 0) ?? []
  );
}

/** Every installed bundle, newest version first. A bundle without both binaries is ignored. */
export async function installedTokenfoldBundles(): Promise<string[]> {
  const root = tokenfoldBundleRoot();
  let names: string[];
  try {
    names = await fs.readdir(root);
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const name of names) {
    const dir = path.join(root, name);
    if (!(await exists(path.join(dir, BINARY_NAME))) || !(await exists(path.join(dir, PROXY_NAME)))) continue;
    found.push(dir);
  }
  return found.toSorted((a, b) => {
    const left = bundleVersionParts(a);
    const right = bundleVersionParts(b);
    for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
      const diff = (right[i] ?? 0) - (left[i] ?? 0);
      if (diff !== 0) return diff;
    }
    return 0;
  });
}

/** The tokenfold CLI: the env override, then the newest bundle, then a binary on PATH. */
export async function resolveTokenfoldBinary(): Promise<string | null> {
  const pinned = (process.env.TERSIO_TOKENFOLD_BIN ?? '').trim();
  if (pinned && (await exists(pinned))) return pinned;
  const [newest] = await installedTokenfoldBundles();
  if (newest) return path.join(newest, BINARY_NAME);
  return which(BINARY_NAME);
}

/** The tokenfold proxy, kept beside the CLI in the same bundle. */
export async function resolveTokenfoldProxyBinary(): Promise<string | null> {
  const cli = await resolveTokenfoldBinary();
  if (cli) {
    const proxy = path.join(path.dirname(cli), PROXY_NAME);
    if (await exists(proxy)) return proxy;
  }
  return which(PROXY_NAME);
}

async function which(name: string): Promise<string | null> {
  const probe = shimCommand(process.platform === 'win32' ? 'where' : 'which', [name]);
  try {
    const { stdout } = await execFile(probe.cmd, probe.args, { timeout: 5000, windowsHide: true });
    const first = stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    return first ?? null;
  } catch {
    return null;
  }
}

async function download(url: string, destination: string, signal?: AbortSignal): Promise<void> {
  const response = await fetch(url, { signal, redirect: 'follow' });
  if (!response.ok) throw new Error(`tokenfold download failed: ${response.status} ${url}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  await fs.writeFile(destination, bytes);
}

/** Runs the freshly extracted CLI once: a bundle that cannot print its version is not installed. */
async function verifyBinary(dir: string, expected: string, signal?: AbortSignal): Promise<string> {
  const binary = path.join(dir, BINARY_NAME);
  const proxy = path.join(dir, PROXY_NAME);
  if (!(await exists(binary)) || !(await exists(proxy))) {
    throw new Error('tokenfold bundle is missing its CLI or proxy binary.');
  }
  const { stdout } = await execFile(binary, ['--version'], { timeout: SMOKE_TIMEOUT_MS, windowsHide: true, signal });
  const found = stdout.match(/\d+\.\d+\.\d+/)?.[0];
  if (found !== expected) throw new Error(`tokenfold smoke test printed "${stdout.trim()}", expected ${expected}.`);
  return found;
}

/** Downloads, verifies, and installs one tokenfold bundle. Returns the installed version. */
export async function installTokenfoldBundle(version: string = TOKENFOLD_PIN, signal?: AbortSignal): Promise<string> {
  if (!VERSION_PATTERN.test(version)) throw new Error(`Invalid tokenfold version: ${version}`);
  const asset = tokenfoldAsset(process.platform, process.arch);
  if (!asset) throw new Error(`Unsupported tokenfold platform: ${process.platform}-${process.arch}`);
  const target = `${process.platform}-${process.arch}`;
  const destination = bundleDir(target, version);
  if (await exists(path.join(destination, BINARY_NAME))) return await verifyBinary(destination, version, signal);

  const root = tokenfoldBundleRoot();
  await fs.mkdir(root, { recursive: true });
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'tersio-tokenfold-'));
  try {
    const base = `https://github.com/${TOKENFOLD_REPO}/releases/download/v${version}`;
    const archive = path.join(stage, asset);
    const sums = path.join(stage, 'SHA256SUMS');
    await download(`${base}/SHA256SUMS`, sums, signal);
    await download(`${base}/${asset}`, archive, signal);
    const expected = parseSha256Sums(await fs.readFile(sums, 'utf8')).get(asset);
    if (!expected) throw new Error(`tokenfold SHA256SUMS has no entry for ${asset}.`);
    const actual = createHash('sha256').update(await fs.readFile(archive)).digest('hex');
    if (actual !== expected) throw new Error(`tokenfold checksum mismatch for ${asset}: got ${actual}.`);

    const extract = path.join(stage, 'extract');
    await fs.mkdir(extract);
    const tar = shimCommand('tar', ['-xzf', archive, '-C', extract]);
    await execFile(tar.cmd, tar.args, { timeout: DOWNLOAD_TIMEOUT_MS, windowsHide: true, signal });
    await verifyBinary(extract, version, signal);

    await fs.mkdir(root, { recursive: true });
    try {
      await fs.rename(extract, destination);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== 'EEXIST' && code !== 'ENOTEMPTY') || !(await exists(path.join(destination, BINARY_NAME)))) throw error;
    }
    return version;
  } finally {
    await fs.rm(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/** Whether a tokenfold bundle or binary is present on this machine. */
export async function hasTokenfold(): Promise<boolean> {
  return (await resolveTokenfoldBinary()) !== null;
}

/** The version of the installed bundle, read from its folder name; null when none is installed. */
export async function installedTokenfoldVersion(): Promise<string | null> {
  const [newest] = await installedTokenfoldBundles();
  return newest ? (path.basename(newest).split('-').pop() ?? null) : null;
}
