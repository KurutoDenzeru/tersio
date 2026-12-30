// Shared helpers for the installer and AI add-ons updater. Node built-ins only — must stay dependency-free.

import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  accessSync,
  closeSync,
  constants,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import fs from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

export interface HttpOptions {
  maxRedirects?: number;
  signal?: AbortSignal;
  // Extra request headers; a GitHub token lifts the unauthenticated rate limit.
  headers?: Record<string, string>;
  // Whole-request budget. A caller with a deadline of its own, such as the doctor's spawn budget, sets this.
  timeout?: number;
}

// Promise.withResolvers is Node 22+; the package supports Node 18+.
export function withResolvers<T>(): PromiseWithResolvers<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** True for a non-null, non-array object from JSON; fields stay `unknown`. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Replace a text file through a unique sibling, keeping its mode and following symlinks. */
export function writeTextAtomic(file: string, text: string): void {
  const target = existsSync(file) ? realpathSync(file) : file;
  mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    const previous = statSync(target, { throwIfNoEntry: false });
    // rename() can replace a read-only file on Unix, so check the target mode before the swap.
    if (previous) accessSync(target, constants.W_OK);
    writeFileSync(temporary, text, {
      encoding: 'utf8',
      ...(previous === undefined ? {} : { mode: previous.mode & 0o777 }),
    });
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** Serialize short read-modify-write work across processes sharing one file. */
export function withFileLock<T>(target: string, work: () => T): T {
  const lock = `${target}.lock`;
  mkdirSync(path.dirname(lock), { recursive: true });
  const deadline = Date.now() + 5000;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      const fd = openSync(lock, 'wx', 0o600);
      try {
        writeFileSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 10_000) {
          rmSync(lock, { force: true });
          continue;
        }
      } catch {
        /* the holder removed it */
      }
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${lock}`, { cause: error });
      Atomics.wait(pause, 0, 0, 25);
    }
  }
  try {
    return work();
  } finally {
    rmSync(lock, { force: true });
  }
}

// os.homedir() can ignore a runtime HOME, so a redirected home would read the real one.
export function homeDir(): string {
  const home = process.env.HOME || process.env.USERPROFILE;
  return home && home.trim() !== '' ? home : os.homedir();
}

function validOmpProfile(profile: string): boolean {
  return (
    /^[a-z0-9][a-z0-9._-]{0,63}$/.test(profile) &&
    !profile.endsWith('.') &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?$/i.test(profile)
  );
}

let ompHostPaths: { agentDir: string; modelsDbPath: string; profile?: string | null } | null = null;

/** Use OMP's resolved paths inside its process instead of reselecting a profile from its environment. */
export function setOmpHostPaths(agentDir: string | null, modelsDbPath?: string, profile?: string | null): void {
  if (agentDir === null) {
    ompHostPaths = null;
    return;
  }
  const cached = ompHostPaths?.agentDir === agentDir ? ompHostPaths : null;
  ompHostPaths = {
    agentDir,
    modelsDbPath: modelsDbPath ?? cached?.modelsDbPath ?? path.join(ompAgentDataDir(agentDir), 'models.db'),
    profile: profile !== undefined ? profile : cached?.profile,
  };
}

export function ompHostModelsDb(): string | null {
  return ompHostPaths?.modelsDbPath ?? null;
}

/** Undefined means the host did not expose a profile; null names its default profile. */
export function ompHostProfile(): string | null | undefined {
  return ompHostPaths?.profile;
}

/** Only the OMP MCP entry passes a profile independently of the inherited shell environment. */
function ompMcpProfileArg(): string | undefined {
  if (process.argv[2] !== 'mcp') return undefined;
  const prefix = '--tersio-omp-profile=';
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

/** A portable MCP profile selector, only when it reproduces the resolved agent directory. */
export function ompMcpProfile(): string | null {
  const agentDir = ompAgentDir();
  if (!agentDir) return null;
  const hostProfile = ompHostProfile();
  if (ompHostPaths && hostProfile === undefined) return null;
  const profile = ompHostPaths
    ? (hostProfile ?? 'default')
    : (ompMcpProfileArg() ?? ((process.env.OMP_PROFILE ?? process.env.PI_PROFILE)?.trim() || 'default'));
  if (profile !== 'default' && !validOmpProfile(profile)) return null;
  const root = path.join(homeDir(), process.env.PI_CONFIG_DIR || '.omp');
  const expected = profile === 'default' ? path.join(root, 'agent') : path.join(root, 'profiles', profile, 'agent');
  return path.resolve(agentDir) === path.resolve(expected) ? profile : null;
}

/** OMP's active user config directory, or null when the selected profile is invalid. */
export function ompAgentDir(): string | null {
  if (ompHostPaths) return ompHostPaths.agentDir;
  const root = path.join(homeDir(), process.env.PI_CONFIG_DIR || '.omp');
  const mcpProfile = ompMcpProfileArg();
  if (mcpProfile !== undefined && !validOmpProfile(mcpProfile)) return null;
  const profile = mcpProfile ?? (process.env.OMP_PROFILE ?? process.env.PI_PROFILE)?.trim();
  if (profile && profile !== 'default') {
    return validOmpProfile(profile) ? path.join(root, 'profiles', profile, 'agent') : null;
  }
  if (mcpProfile !== undefined) return path.join(root, 'agent');
  const moved = process.env.PI_CODING_AGENT_DIR;
  const legacyProfile = process.env.PI_PROFILE?.trim();
  // OMP discards the inherited legacy profile directory when its canonical selector chooses default.
  const inherited =
    legacyProfile &&
    legacyProfile !== 'default' &&
    validOmpProfile(legacyProfile) &&
    moved === path.join(root, 'profiles', legacyProfile, 'agent');
  return moved && !inherited ? path.resolve(moved) : path.join(root, 'agent');
}

/** OMP stores agent data in XDG only after the matching profile's data directory exists. */
export function ompAgentDataDir(agentDir: string): string {
  const xdg = process.env.XDG_DATA_HOME;
  if (!xdg || (process.platform !== 'linux' && process.platform !== 'darwin')) return agentDir;
  const root = path.join(homeDir(), process.env.PI_CONFIG_DIR || '.omp');
  const relative = path.relative(root, agentDir).split(path.sep);
  let profileDir = '';
  if (!(relative.length === 1 && relative[0] === 'agent')) {
    if (relative.length !== 3 || relative[0] !== 'profiles' || relative[2] !== 'agent') return agentDir;
    const profile = relative[1]!;
    if (!validOmpProfile(profile) || profile === 'default') return agentDir;
    const selected = ompMcpProfileArg() ?? (process.env.OMP_PROFILE ?? process.env.PI_PROFILE)?.trim();
    if ((!selected || selected === 'default') && process.env.PI_CODING_AGENT_DIR === agentDir) return agentDir;
    profileDir = path.join('profiles', profile);
  }
  const dataDir = path.join(xdg, 'omp', profileDir);
  return existsSync(dataDir) ? dataDir : agentDir;
}

/** Plugin packages follow OMP's profile root, or its migrated XDG data root. */
export function ompPluginsDir(): string | null {
  const agentDir = ompAgentDir();
  if (!agentDir) return null;
  const root = path.join(homeDir(), process.env.PI_CONFIG_DIR || '.omp');
  const hostProfile = ompHostProfile();
  const profile =
    hostProfile !== undefined
      ? hostProfile
      : (ompMcpProfileArg() ?? (process.env.OMP_PROFILE ?? process.env.PI_PROFILE)?.trim());
  const configRoot = profile && profile !== 'default' ? path.join(root, 'profiles', profile) : root;
  const dataDir = ompAgentDataDir(agentDir);
  return path.join(dataDir === agentDir ? configRoot : dataDir, 'plugins');
}

/** Windows cannot spawn a `.cmd`/`.bat` shim, so one goes through cmd.exe: an explicit shim path, or a bare name whose `<name>.cmd` or `<name>.bat` sits on PATH. A real `.exe` or POSIX binary passes through. */
export function shimCommand(cmd: string, args: string[]): { cmd: string; args: string[] } {
  if (process.platform !== 'win32') return { cmd, args };
  if (/\.(?:cmd|bat)$/i.test(cmd) || hasCmdShim(cmd))
    return { cmd: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', cmd, ...args] };
  return { cmd, args };
}

function hasCmdShim(cmd: string): boolean {
  if (cmd.includes('/') || cmd.includes('\\')) return false;
  return (process.env.PATH || '')
    .split(path.delimiter)
    .some((dir) => dir !== '' && ['cmd', 'bat'].some((ext) => existsSync(path.join(dir, `${cmd}.${ext}`))));
}

/** rtk's own dirs: `config_dir()` for config.toml and `data_local_dir()` for history.db, which differ per platform; a guess here empties the Gain charts. */
export function rtkDirs(): { data: string; config: string } {
  if (process.platform === 'darwin') {
    const base = path.join(homeDir(), 'Library', 'Application Support', 'rtk');
    return { data: base, config: base };
  }
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(homeDir(), 'AppData', 'Local');
    const roaming = process.env.APPDATA || path.join(homeDir(), 'AppData', 'Roaming');
    return { data: path.join(local, 'rtk'), config: path.join(roaming, 'rtk') };
  }
  const xdgData = process.env.XDG_DATA_HOME || path.join(homeDir(), '.local', 'share');
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(homeDir(), '.config');
  return { data: path.join(xdgData, 'rtk'), config: path.join(xdgConfig, 'rtk') };
}

/** The RTK project, named once: the release feed and the release page both read it. */
export const RTK_REPO = 'rtk-ai/rtk';
/** rtk ships its own binary and installer; Tersio only ever binds the one a user already has. */
export const RTK_INSTALL_DOCS = 'https://www.rtk-ai.app/docs/getting-started/installation/';
export const RTK_RELEASE_API = `https://api.github.com/repos/${RTK_REPO}/releases/latest`;
/** The Tokenfold project, read the same way: the binary's version against the latest release tag. */
export const TOKENFOLD_REPO = 'tokenfoldlabs-ai/tokenfold';
export const TOKENFOLD_RELEASE_API = `https://api.github.com/repos/${TOKENFOLD_REPO}/releases/latest`;
/** Caveman's bodies, as paths in the repository. A body is fetched at a release tag, never at the tip. */
export const CAVEMAN_BODY_PATHS = {
  full: 'skills/caveman/SKILL.md',
  ultra: 'skills/ultracave/SKILL.md',
  megacave: 'skills/megacave/SKILL.md',
} as const;
export const CAVEMAN_RAW = 'https://raw.githubusercontent.com/JuliusBrussee/caveman';
export const CAVEMAN_RELEASES = 'https://api.github.com/repos/JuliusBrussee/caveman/releases/latest';

/** The newest published Caveman release, so a body comes from an immutable tag. */
export async function cavemanRelease(): Promise<string | null> {
  try {
    // The release feed is rate-limited without a token, so the environment's token is used when there is one.
    const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    const json = await fetchJson<{ tag_name?: string }>(
      CAVEMAN_RELEASES,
      token ? { headers: { Authorization: `Bearer ${token}` } } : {},
    );
    return json.tag_name ?? null;
  } catch {
    return null;
  }
}

/** This project, named once: the update check reads its releases beside the registry's tag. */
export const TERSIO_REPO = 'KurutoDenzeru/tersio';
export const TERSIO_RELEASE_API = `https://api.github.com/repos/${TERSIO_REPO}/releases/latest`;

/**
 * The `modelRoles:` entries whose provider is `litellm`, read without a YAML dependency.
 * A role's model is a scalar on the same line, which is the shape OMP writes; anything else is
 * reported as unknown rather than guessed, so `doctor` never claims a role it did not read.
 */
export function litellmRoleIds(config: string): string[] | null {
  const out: string[] = [];
  let inRoles = false;
  // A BOM from a Windows editor would hide the `modelRoles:` header from column zero.
  for (const raw of config.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    // A trailing comment is legal on the header and on every value.
    const line = raw.replace(/(^|\s)#.*$/, '');
    if (line.trim() === '') continue;
    // An inline map is a shape this reader cannot resolve: unknown, never "none".
    if (/^modelRoles:\s*\S/.test(line)) return null;
    if (/^modelRoles:\s*$/.test(line)) {
      inRoles = true;
      continue;
    }
    if (!inRoles) continue;
    // A key back at column zero ends the block; each role inside it is one indented `role: model` pair.
    if (!/^\s/.test(line)) break;
    const pair = /^\s+([\w.-]+):\s*(.*)$/.exec(line);
    // A role line this shape cannot read would silently vanish, so the answer is unknown.
    if (!pair) return null;
    const value = pair[2].trim().replace(/^['"]|['"]$/g, '');
    // A role with no scalar here is a nested map: the reader cannot resolve it, so it says so.
    if (value === '') return null;
    if (value.split('/')[0] === 'litellm') out.push(`${pair[1]}: ${value}`);
  }
  return out;
}

// A fetch that returns an error page or a truncated body must not reach the extension tree.
export function ruleBodyProblem(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed === '') return 'empty body';
  if (/^\s*<(!doctype|html)/i.test(trimmed)) return 'HTML page, not markdown';
  if (/^\s*404\b/im.test(trimmed)) return 'upstream 404 page';
  if (trimmed.length < 800) return `truncated (${trimmed.length} chars)`;
  return null;
}

export interface RtkRelease {
  tag_name?: string;
}

// First executable `name` on PATH, then any extra dirs, then the managed Bun bin dir.
function firstExecutable(
  name: string,
  managedDir: string | null,
  extraDirs: ReadonlyArray<string> = [],
): string | null {
  const ext = process.platform === 'win32' ? '.cmd' : '';
  const candidates = [...(process.env.PATH || '').split(path.delimiter).filter(Boolean), ...extraDirs].flatMap(
    (dir) => [path.join(dir, name + ext), path.join(dir, name)],
  );
  if (managedDir) candidates.push(path.join(managedDir, name + ext), path.join(managedDir, name));
  for (const candidate of candidates) {
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      /* keep searching */
    }
  }
  return null;
}

// rtk's own installer drops the binary in ~/.local/bin, which a fresh shell may not have on PATH yet.
export function resolveRtkBinary(managedDir = path.join(homeDir(), '.bun', 'bin')): string | null {
  return firstExecutable(process.platform === 'win32' ? 'rtk.exe' : 'rtk', managedDir, [
    path.join(homeDir(), '.local', 'bin'),
  ]);
}

// `pip install --user` drops console scripts in a directory that is usually not on PATH (macOS: ~/Library/Python/3.x/bin), so the probe reads python's own user base.
let tokenfoldUserDir: { home: string; dir: string | null } | null = null;
function tokenfoldUserScriptDir(): string | null {
  const home = homeDir();
  if (tokenfoldUserDir?.home === home) return tokenfoldUserDir.dir;
  let dir: string | null = null;
  try {
    const base = execFileSync('python3', ['-m', 'site', '--user-base'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    }).trim();
    if (base) dir = path.join(base, process.platform === 'win32' ? 'Scripts' : 'bin');
  } catch {
    /* no python3 on PATH: the static candidates still stand */
  }
  tokenfoldUserDir = { home, dir };
  return dir;
}

// Tokenfold ships as a pip/uv package whose console script often lands off PATH, so the probe walks python's user-script dir and ~/.local/bin (uv's tool bin) after PATH; no managed dir by default.
export function resolveTokenfoldBinary(managedDir: string | null = null): string | null {
  // A pinned path wins: a uv or pipx install somewhere unusual, and the tests that need a known binary.
  const pinned = (process.env.TERSIO_TOKENFOLD_BIN ?? '').trim();
  if (pinned) return existsSync(pinned) && !statSync(pinned).isDirectory() ? pinned : null;
  const user = tokenfoldUserScriptDir();
  const extraDirs = [user, path.join(homeDir(), '.local', 'bin')].filter((dir): dir is string => dir !== null);
  return firstExecutable(process.platform === 'win32' ? 'tokenfold.exe' : 'tokenfold', managedDir, extraDirs);
}

// A host binary to scan for its subagent marker.
export function resolveHostBinary(name: string, managedDir = path.join(homeDir(), '.bun', 'bin')): string | null {
  return firstExecutable(name, managedDir);
}

/**
 * Known Codex CLI homes, including the copy bundled inside the desktop app. The desktop does not
 * put that binary on PATH, so every platform needs its own app-resource candidates.
 */
export function codexBinaryCandidates(
  platform: NodeJS.Platform = process.platform,
  home = homeDir(),
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (platform === 'darwin') {
    return [
      '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
      p.join(
        home,
        'Applications',
        'ChatGPT.app',
        'Contents',
        'Resources',
        'codex-cli',
        'CodexCLI.app',
        'Contents',
        'MacOS',
        'codex',
      ),
      '/Applications/Codex.app/Contents/MacOS/codex',
      p.join(home, 'Applications', 'Codex.app', 'Contents', 'MacOS', 'codex'),
      '/Applications/OpenAI Codex.app/Contents/MacOS/codex',
      p.join(home, '.local', 'bin', 'codex'),
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
    ];
  }
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || p.join(home, 'AppData', 'Local');
    const roaming = env.APPDATA || p.join(home, 'AppData', 'Roaming');
    const programFiles = env.ProgramFiles || p.join(home, 'Program Files');
    const app = (root: string, name: string): string[] => [
      p.join(root, name, 'resources', 'codex-cli', 'codex.exe'),
      p.join(root, name, 'resources', 'codex-cli', 'CodexCLI.exe'),
      p.join(root, name, 'resources', 'app.asar.unpacked', 'codex-cli', 'codex.exe'),
      p.join(root, name, 'codex.exe'),
    ];
    return [
      ...app(p.join(local, 'Programs'), 'ChatGPT'),
      ...app(p.join(local, 'Programs'), 'Codex'),
      ...app(programFiles, 'ChatGPT'),
      ...app(programFiles, 'Codex'),
      p.join(roaming, 'npm', 'codex.cmd'),
      p.join(roaming, 'npm', 'codex.ps1'),
      p.join(home, '.bun', 'bin', 'codex.exe'),
    ];
  }
  return [
    p.join(home, '.local', 'bin', 'codex'),
    p.join(home, '.npm-global', 'bin', 'codex'),
    p.join(home, '.local', 'share', 'pnpm', 'codex'),
    '/usr/local/bin/codex',
    '/usr/bin/codex',
    '/opt/ChatGPT/resources/codex-cli/codex',
    '/opt/Codex/codex',
    '/usr/lib/chatgpt/resources/codex-cli/codex',
  ];
}

/** Codex may be bundled in the desktop app, so its CLI is not always on the launcher's PATH. */
export function resolveCodexBinary(): string | null {
  const pinned = (process.env.CODEX_CLI_PATH ?? '').trim();
  if (pinned && existsSync(pinned)) return pinned;
  const onPath = resolveHostBinary('codex');
  if (onPath) return onPath;
  return (
    codexBinaryCandidates().find((candidate) => {
      try {
        return existsSync(candidate) && !statSync(candidate).isDirectory();
      } catch {
        return false;
      }
    }) ?? null
  );
}

/** Codex is present when its CLI, its config home, or its desktop app is on the machine. */
export function codexPresent(): boolean {
  if (resolveCodexBinary() !== null) return true;
  const home = homeDir();
  const codexHomeDir = (process.env.CODEX_HOME ?? '').trim() || path.join(home, '.codex');
  if (existsSync(codexHomeDir)) return true;
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const markers =
    process.platform === 'darwin'
      ? [
          '/Applications/ChatGPT.app',
          path.join(home, 'Applications', 'ChatGPT.app'),
          '/Applications/Codex.app',
          path.join(home, 'Applications', 'Codex.app'),
          path.join(home, 'Library', 'Application Support', 'ChatGPT'),
        ]
      : process.platform === 'win32'
        ? [
            path.join(local, 'Programs', 'ChatGPT'),
            path.join(local, 'Programs', 'Codex'),
            path.join(home, 'AppData', 'Roaming', 'ChatGPT'),
          ]
        : [
            '/opt/ChatGPT',
            '/opt/Codex',
            '/usr/lib/chatgpt',
            path.join(home, '.local', 'share', 'ChatGPT'),
            path.join(home, '.config', 'ChatGPT'),
          ];
  return markers.some((marker) => existsSync(marker));
}

// The platform's opener, as one command plus argv, shared by the CLI and the /tersio command.
export function openCommand(target: string): [string, string[]] {
  if (process.platform === 'darwin') return ['open', [target]];
  // `start` is a cmd builtin, not an executable: spawning it by name fails with ENOENT.
  if (process.platform === 'win32') return [process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'start', '', target]];
  return ['xdg-open', [target]];
}

// Walk up to the nearest package.json; identical for the source and compiled trees.
export function findPackageRoot(fromDir: string): string {
  let dir = fromDir;
  for (;;) {
    if (existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('package root not found');
    dir = parent;
  }
}

/** Where a mode's rule bodies sit: beside the module, else the package's own `extensions/<name>`. */
export function ruleDir(name: string, ownDir: string): string {
  if (existsSync(path.join(ownDir, 'rule.md'))) return ownDir;
  try {
    return path.join(findPackageRoot(ownDir), 'extensions', name);
  } catch {
    return ownDir;
  }
}

// The 3xx+location redirect rule shared by httpsGet/httpsDownload.
function redirectNext(res: { statusCode?: number; headers: { location?: string } }, url: string): string | null {
  if (res.statusCode !== undefined && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
    return new URL(res.headers.location, url).href;
  }
  return null;
}

// pi sets PI_CODING_AGENT; OMP does not. It reads PI_CODING_AGENT_DIR to relocate, so the override only counts there.
export function isPiProcess(): boolean {
  return process.env.PI_CODING_AGENT === 'true';
}

export function piAgentDir(): string {
  const override = process.env.PI_CODING_AGENT_DIR;
  return isPiProcess() && override ? override : path.join(homeDir(), '.pi', 'agent');
}

export function isPigProcess(): boolean {
  return process.env.AI_AGENT === 'pig' || process.env.PIG_CODING_AGENT === 'true';
}

export function pigAgentDir(): string {
  if (process.env.PIG_USE_PI_DIRS === '1') return piAgentDir();
  const override = process.env.PIG_CODING_AGENT_DIR;
  if (override) return override;
  // PiG resolves its root in this order: PIG_HOME, XDG_CONFIG_HOME/pig, then ~/.pig.
  const pigHome = process.env.PIG_HOME;
  if (pigHome) return path.join(pigHome, 'agent');
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg) return path.join(xdg, 'pig', 'agent');
  return path.join(homeDir(), '.pig', 'agent');
}

export function isPiLikeProcess(): boolean {
  return isPiProcess() || isPigProcess();
}

export function httpsGet(url: string, opts: HttpOptions = {}): Promise<string> {
  const { promise, resolve, reject } = withResolvers<string>();
  const maxRedirects = opts.maxRedirects ?? 5;
  const req = https.get(
    url,
    { headers: { 'User-Agent': 'tersio', Accept: 'application/json,*/*', ...opts.headers }, signal: opts.signal },
    (res) => {
      const next = redirectNext(res, url);
      if (next) {
        if (maxRedirects <= 0) {
          res.resume();
          reject(new Error(`Too many redirects fetching ${url}`));
          return;
        }
        res.resume();
        resolve(httpsGet(next, { maxRedirects: maxRedirects - 1, signal: opts.signal }));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        return;
      }
      let body = '';
      // Streamed accumulation: fine for tens of KB.
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => resolve(body));
    },
  );
  req.on('error', reject);
  req.setTimeout(opts.timeout ?? 30000, () => req.destroy(new Error(`Timeout fetching ${url}`)));
  return promise;
}

export function httpsGetBuffer(url: string, opts: HttpOptions = {}): Promise<Buffer> {
  const { promise, resolve, reject } = withResolvers<Buffer>();
  const maxRedirects = opts.maxRedirects ?? 5;
  const req = https.get(
    url,
    { headers: { 'User-Agent': 'tersio', Accept: '*/*', ...opts.headers }, signal: opts.signal },
    (res) => {
      const next = redirectNext(res, url);
      if (next) {
        if (maxRedirects <= 0) {
          res.resume();
          reject(new Error(`Too many redirects downloading ${url}`));
          return;
        }
        res.resume();
        resolve(httpsGetBuffer(next, { ...opts, maxRedirects: maxRedirects - 1 }));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
    },
  );
  req.on('error', reject);
  req.setTimeout(opts.timeout ?? 30000, () => req.destroy(new Error(`Timeout fetching ${url}`)));
  return promise;
}

export function httpsDownload(url: string, dest: string, opts: HttpOptions = {}): Promise<void> {
  const { promise, resolve, reject } = withResolvers<void>();
  const maxRedirects = opts.maxRedirects ?? 5;
  const req = https.get(url, { headers: { 'User-Agent': 'tersio', Accept: '*/*' } }, (res) => {
    const next = redirectNext(res, url);
    if (next) {
      if (maxRedirects <= 0) {
        res.resume();
        reject(new Error(`Too many redirects downloading ${url}`));
        return;
      }
      res.resume();
      resolve(httpsDownload(next, dest, { maxRedirects: maxRedirects - 1 }));
      return;
    }
    if (res.statusCode !== 200) {
      res.resume();
      reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      return;
    }
    const file = createWriteStream(dest);
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      req.destroy();
      file.destroy();
      reject(err);
    };
    res.on('error', fail);
    res.on('aborted', () => fail(new Error(`Aborted downloading ${url}`)));
    file.on('error', fail);
    res.pipe(file);
    file.on('finish', () => {
      if (settled) return;
      file.close((err) => {
        if (settled) return;
        settled = true;
        if (err) {
          req.destroy();
          file.destroy();
          reject(err);
        } else {
          resolve();
        }
      });
    });
  });
  req.on('error', reject);
  req.setTimeout(120000, () => req.destroy(new Error(`Timeout downloading ${url}`)));
  return promise;
}

export async function fetchJson<T>(url: string, opts: HttpOptions = {}): Promise<T> {
  const body = await httpsGet(url, opts);
  try {
    return JSON.parse(body) as T;
  } catch {
    throw new Error(`${url} did not return JSON`);
  }
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export async function readTextIfExists(p: string): Promise<string | null> {
  try {
    return await fs.readFile(p, 'utf8');
  } catch {
    return null;
  }
}

// Chunked: a 200 MiB binary never fits memory. `tail` keeps needle.length-1 bytes in case a match spans chunks.
export async function fileContains(filePath: string, needleText: string): Promise<boolean> {
  const needle = Buffer.from(needleText, 'utf8');
  if (needle.length === 0) return false;
  const keep = needle.length - 1;
  let handle;
  try {
    handle = await fs.open(filePath, 'r');
    const { size } = await handle.stat();
    const chunk = Buffer.allocUnsafe(1 << 20);
    let tail = Buffer.alloc(0);
    for (let position = 0; position < size;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) break;
      const window = Buffer.concat([tail, chunk.subarray(0, bytesRead)]);
      if (window.includes(needle)) return true;
      tail = window.subarray(Math.max(0, window.length - keep));
      position += bytesRead;
    }
    return false;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

// Tersio data home: ~/.tersio. First use moves legacy ~/.omp/plugins/tersio-* files over so installs keep history.
const migratedTersioFiles = new Set<string>();

export function tersioHome(): string {
  // Matches the other TERSIO_* overrides so a test never reads the real home.
  const override = process.env.TERSIO_HOME;
  if (override && override.trim() !== '') return override;
  return path.join(homeDir(), '.tersio');
}

export function tersioDataPath(name: string, legacy: string): string {
  const dest = path.join(tersioHome(), name);
  if (!migratedTersioFiles.has(name)) {
    migratedTersioFiles.add(name);
    try {
      if (!existsSync(dest)) {
        const src = path.join(homeDir(), '.omp', 'plugins', legacy);
        if (existsSync(src)) {
          mkdirSync(tersioHome(), { recursive: true });
          renameSync(src, dest);
        }
      }
    } catch {
      /* best-effort; callers tolerate a missing file */
    }
  }
  return dest;
}

export function normalizeRtkVersion(value: string | undefined): string {
  return String(value || '')
    .replace(/^rtk\s+/i, '')
    .replace(/^v/i, '')
    .trim();
}
