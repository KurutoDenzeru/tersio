// One MCP server for every Tersio host. Retrieval, modes, and stats live in `tersio mcp`; no
// second Headroom MCP entry is installed.

import fs, { realpathSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { HOST_CAPS, hostCap } from './host-caps.ts';
import { findTopLevelKey, spliceNestedKey, splicePath, spliceStringArrayPrefix, spliceStringArrayTail, spliceTopLevelKey, withoutStringArrayValue } from './jsonc-edit.ts';
import { findPackageRoot, ompMcpProfile, resolveHostBinary } from './utils.ts';

export { spliceTopLevelKey } from './jsonc-edit.ts';

const SERVER = 'tersio';
const IS_WINDOWS = process.platform === 'win32';

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const stripped = text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (part) =>
      part.startsWith('"') ? part : ' ',
    );
    const parsed: unknown = JSON.parse(stripped.replace(/"(?:\\.|[^"\\])*"|,\s*(?=[}\]])/g, (part, offset: number) => {
      if (part.startsWith('"')) return part;
      let previous = offset - 1;
      while (previous >= 0 && /\s/.test(stripped[previous])) previous--;
      return previous >= 0 && !'{[,'.includes(stripped[previous]) ? '' : part;
    }));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function readJson(file: string, allowEmpty = false): Record<string, unknown> | null {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return allowEmpty && !text.trim() ? {} : parseJson(text);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null;
  }
}

/**
 * The installed bin names node in its shebang, so a bare launch boots node and pays a second boot
 * once the CLI hands itself to bun. With bun on the machine and the entry point to run, the server
 * starts under bun directly and the node image never exists.
 */
function bunLaunch(bin: string): { command: string; args: string[] } | null {
  // The bin is a node script next to the tree it runs, and a symlink to it resolves to the same file.
  let script = bin;
  try {
    script = realpathSync(bin);
  } catch {
    /* keep the bin path: it may still be the script */
  }
  if (!script.endsWith('.js')) return null;
  const bun = resolveHostBinary(IS_WINDOWS ? 'bun.exe' : 'bun');
  return bun ? { command: bun, args: [script, 'mcp'] } : null;
}

/**
 * The client spawns this command with the PATH it inherited at launch, and a GUI-launched agent
 * never reads a shell profile. An absolute path is written whenever the binary is findable now;
 * the bare name stays the fallback so a moved install still starts.
 */
function launch(): { command: string; args: string[] } {
  const bun = resolveHostBinary(IS_WINDOWS ? 'bun.exe' : 'bun');
  if (bun) {
    try {
      const root = findPackageRoot(path.dirname(fileURLToPath(import.meta.url)));
      const source = path.join(root, 'tersio.ts');
      if (fs.existsSync(source)) return { command: bun, args: [source, 'mcp'] };
      // A published package has no root source file; with bun present its own build is still this
      // package, while the `tersio` on PATH may be an older installation.
      const built = path.join(root, 'dist', 'tersio.js');
      if (fs.existsSync(built)) return { command: bun, args: [built, 'mcp'] };
    } catch {
      /* a copied extension tree may have no package manifest */
    }
  }
  const bin = resolveHostBinary('tersio');
  if (bin) {
    const underBun = bunLaunch(bin);
    if (underBun) return underBun;
  }
  return { command: bin ?? 'tersio', args: ['mcp'] };
}

function entry(host: string): Record<string, unknown> {
  const { command, args } = launch();
  const profile = host === 'omp' ? ompMcpProfile() : null;
  if (profile !== null) args.push(`--tersio-omp-profile=${profile}`);
  return mcpKey(host) === 'mcp'
    ? { type: 'local', command: [command, ...args], enabled: true }
    : { command, args, enabled: true };
}

/** The command a plugin-host manifest points at; Claude Code reads command and args, not `enabled`. */
export function tersioMcpLaunch(): { command: string; args: string[] } {
  return launch();
}

function writeIfChanged(file: string, next: string): boolean {
  try {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === next) return true;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, next, 'utf8');
    return true;
  } catch {
    return false;
  }
}

function mcpFile(host: string): string | null {
  return hostCap(host)?.mcpFile() ?? null;
}

function mcpKey(host: string): 'mcpServers' | 'mcp' {
  return hostCap(host)?.mcp === 'mcp' ? 'mcp' : 'mcpServers';
}

function serverMap(host: string, data: Record<string, unknown>): Record<string, unknown> {
  const section = data[mcpKey(host)];
  return section && typeof section === 'object' && !Array.isArray(section) ? section as Record<string, unknown> : {};
}

function mcpFiles(host: string): string[] {
  const file = mcpFile(host);
  if (!file) return [];
  if (host !== 'opencode') return [file];
  const dir = path.dirname(file);
  return ['config.json', 'opencode.json', 'opencode.jsonc'].map((name) => path.join(dir, name));
}

function mcpState(host: string): {
  server: unknown;
  present: boolean;
  disabled: boolean;
  source: string | null;
  commandSource: string | null;
  argsSource: string | null;
} | null {
  let server: unknown;
  let present = false;
  let source: string | null = null;
  let commandSource: string | null = null;
  let argsSource: string | null = null;
  let enabledSource: string | null = null;
  let disabledServers: unknown;
  let disabledSource: string | null = null;
  let enabledServers: unknown;
  for (const file of mcpFiles(host)) {
    const data = readJson(file, host === 'opencode');
    if (!data) return null;
    const section = data[mcpKey(host)];
    if (section !== undefined && (!section || typeof section !== 'object' || Array.isArray(section))) return null;
    const servers = serverMap(host, data);
    if (Object.hasOwn(servers, SERVER)) {
      const next = servers[SERVER];
      const merge = server && next && typeof server === 'object' && typeof next === 'object' &&
        !Array.isArray(server) && !Array.isArray(next);
      if (!merge) commandSource = argsSource = enabledSource = null;
      if (next && typeof next === 'object' && !Array.isArray(next)) {
        if (Object.hasOwn(next, 'command')) commandSource = file;
        if (Object.hasOwn(next, 'args')) argsSource = file;
        if (Object.hasOwn(next, 'enabled')) enabledSource = file;
      }
      server = merge ? { ...server as Record<string, unknown>, ...next as Record<string, unknown> } : next;
      present = true;
      source = file;
    }
    if (host === 'omp') {
      disabledServers = data.disabledServers;
      enabledServers = data.enabledServers;
      if (Object.hasOwn(data, 'disabledServers')) disabledSource = file;
    }
  }
  const serverEntry = server && typeof server === 'object' && !Array.isArray(server)
    ? server as Record<string, unknown>
    : null;
  const disabledByList = Array.isArray(disabledServers) && disabledServers.includes(SERVER);
  const enabledByList = Array.isArray(enabledServers) && enabledServers.includes(SERVER);
  const disabled = present && (disabledByList || (serverEntry?.enabled === false && !enabledByList));
  return {
    server,
    present,
    disabled,
    source: disabledByList ? disabledSource : disabled ? enabledSource : source,
    commandSource,
    argsSource,
  };
}

/** Enabled Tersio server configuration for a host, or null when absent or disabled. */
export function enabledTersioMcpEntry(host: string): Record<string, unknown> | null {
  const state = mcpState(host);
  if (!state?.present || state.disabled || !state.server || typeof state.server !== 'object' || Array.isArray(state.server)) return null;
  return state.server as Record<string, unknown>;
}

/** True when this host has an MCP config Tersio knows how to write. */
export function tersioMcpSupported(host: string): boolean {
  return hostCap(host)?.mcp != null;
}

/** True when this host names Tersio's MCP server, through a config file or its bundle patch. */
export function tersioMcpConfigured(host: string): boolean {
  const bundle = hostCap(host)?.mcpBundle;
  if (bundle) return bundle();
  const file = mcpFile(host);
  if (!file) return false;
  return mcpState(host)?.present ?? false;
}

/** Whether a file-backed MCP entry is present, or null when its config cannot be inspected. */
export function tersioMcpConfigState(host: string): boolean | null {
  return mcpState(host)?.present ?? null;
}

/** A missing literal launch path, without guessing about PATH, templates, or arbitrary arguments. */
export function tersioMcpMissingPath(host: string): string | null {
  const state = mcpState(host);
  if (state?.disabled) return null;
  const server = state?.server;
  if (!server || typeof server !== 'object' || Array.isArray(server)) return null;
  const { type, command, args } = server as { type?: unknown; command?: unknown; args?: unknown };
  if (type !== undefined && type !== 'local' && type !== 'stdio') return null;
  const program = Array.isArray(command) ? command[0] : command;
  if (typeof program !== 'string') return null;
  const script = Array.isArray(command) ? command[1] : Array.isArray(args) ? args[0] : undefined;
  const paths = /^(bun|node|nodejs)(\.exe)?$/i.test(path.basename(program)) ? [program, script] : [program];
  for (const candidate of paths) {
    if (
      typeof candidate !== 'string' ||
      !path.isAbsolute(candidate) ||
      /\$(?:\{[^}]*\}|[a-z_][a-z0-9_]*)|%[^%]+%|\{(?:env|file):[^}]*\}/i.test(candidate)
    ) continue;
    try {
      fs.statSync(candidate);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return candidate;
    }
  }
  return null;
}

function isJsonc(file: string): boolean {
  return file.toLowerCase().endsWith('.jsonc');
}

/** Computes one comment-preserving edit and checks it against the intended data. */
function editJsonc(file: string, data: Record<string, unknown>, edit: (text: string) => string | null): string | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const next = edit(text);
  return next !== null && isDeepStrictEqual(parseJson(next), data) ? next : null;
}

function isTersioScript(script: string): boolean {
  if (!path.isAbsolute(script)) return false;
  const resolved = path.resolve(script);
  try {
    const root = findPackageRoot(path.dirname(fileURLToPath(import.meta.url)));
    if (resolved === path.join(root, 'tersio.ts') || resolved === path.join(root, 'dist', 'tersio.js')) return true;
  } catch {
    /* A copied extension tree may have no package manifest. */
  }
  if (path.basename(resolved) === 'tersio.ts') {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(resolved), 'package.json'), 'utf8')) as { name?: unknown; bin?: { tersio?: unknown } };
      if (manifest.name === '@krtclcdy/tersio' && manifest.bin?.tersio === 'dist/tersio.js' && fs.existsSync(resolved)) return true;
    } catch {
      /* An unidentifiable checkout remains a custom launcher. */
    }
  }
  const suffix = resolved.split(path.sep).slice(-5).join('/');
  return (IS_WINDOWS ? suffix.toLowerCase() : suffix) === 'node_modules/@krtclcdy/tersio/dist/tersio.js';
}

/**
 * Flags a user adds to the entry through the documented `mcp --dashboard` wiring. They are
 * preserved verbatim; any other flag is the user's own command and the entry stays theirs.
 */
const PROFILE_TAIL = '--tersio-omp-profile=';

/** The profile selector anywhere in the array, and the rest. A hand edit can put it before a flag. */
function splitProfile(args: string[]): { rest: string[]; tail: string[] } {
  return {
    rest: args.filter((arg) => !arg.startsWith(PROFILE_TAIL)),
    tail: args.filter((arg) => arg.startsWith(PROFILE_TAIL)),
  };
}

function splitOmpFlags(args: string[]): { core: string[]; flags: string[] } {
  const core = [...args];
  const flags: string[] = [];
  for (; ;) {
    const tail = core.at(-1);
    if (tail === '--dashboard' || tail === '--open') {
      flags.unshift(core.pop()!);
      continue;
    }
    if (core.length >= 2 && core.at(-2) === '--port') {
      flags.unshift(...(core.splice(-2) as [string, string]));
      continue;
    }
    break;
  }
  return { core, flags };
}

function ownedOmpArgs(server: unknown): string[] | null {
  if (!server || typeof server !== 'object' || Array.isArray(server)) return null;
  if (Object.keys(server).some((key) => key !== 'command' && key !== 'args' && key !== 'enabled')) return null;
  const { command, args } = server as { command?: unknown; args?: unknown };
  if (typeof command !== 'string' || !Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) return null;
  const core = splitOmpFlags(splitProfile(args).rest).core;
  if (core.length === 1 && core[0] === 'mcp') {
    if (command === 'tersio' || command === resolveHostBinary('tersio')) return args;
    try {
      if (isTersioScript(realpathSync(command))) return args;
    } catch {
      /* An unavailable or custom executable is not proof of ownership. */
    }
  }
  if (/^bun(?:\.exe)?$/i.test(path.basename(command)) && core.length === 2 &&
    core[1] === 'mcp' && isTersioScript(core[0])) return args;
  return null;
}

/**
 * The entry an existing Tersio server should carry: this install's launcher plus the flags the
 * user opted into (`--dashboard`, `--port`, `--open`) and the OMP profile tail. Null when the
 * entry is absent or is not provably Tersio's — a custom launcher is the user's, not ours.
 */
function desiredEntry(host: string, server: unknown): { command: string; args: string[] } | null {
  // Only OMP is recognised here: its ownership rule is the one this build can prove.
  if (host !== 'omp') return null;
  const owned = ownedOmpArgs(server);
  if (!owned) return null;
  const { core: bare, flags } = splitOmpFlags(splitProfile(owned).rest);
  const mcpAt = bare.indexOf('mcp');
  if (mcpAt < 0) return null;
  const { command, args } = launch();
  // The profile tail is not part of this answer: refreshOmpProfile owns it and edits it in place,
  // keeping the comments a caller wrote inside the array.
  return { command, args: [...args.slice(0, args.indexOf('mcp') + 1), ...flags] };
}

/** True when an existing Tersio entry points at another copy of the CLI (a registry install, an old checkout). */
export function tersioMcpStale(host: string): boolean {
  const file = mcpFile(host);
  if (!file) return false;
  const data = readJson(file);
  if (!data) return false;
  const server = serverMap(host, data).tersio;
  const desired = desiredEntry(host, server);
  if (!desired) return false;
  const current = server as { command?: unknown; args?: unknown };
  // The profile tail is entry()'s own, and refreshOmpProfile owns it: comparing it here would
  // report every freshly written entry as stale and make --fix a no-op that always "succeeds".
  const currentArgs = splitProfile(
    (Array.isArray(current.args) ? current.args : []).filter((arg): arg is string => typeof arg === 'string'),
  ).rest;
  return current.command !== desired.command || !isDeepStrictEqual(currentArgs, desired.args);
}

/**
 * Points an existing Tersio entry at this install, keeping its flags. Never adds an entry: a
 * machine that switched the MCP server off must not get it back from a build or a repair.
 */
export function repointTersioMcp(host: string): boolean {
  const file = mcpFile(host);
  if (!file) return false;
  const data = readJson(file);
  if (!data) return false;
  const servers = serverMap(host, data);
  if (!Object.hasOwn(servers, SERVER)) return true;
  const desired = desiredEntry(host, servers[SERVER]);
  if (!desired) return true;
  const server = servers[SERVER] as Record<string, unknown>;
  const { rest: currentArgs, tail } = splitProfile(
    (Array.isArray(server.args) ? server.args : []).filter((arg): arg is string => typeof arg === 'string'),
  );
  if (server.command === desired.command && isDeepStrictEqual(currentArgs, desired.args)) return true;
  const next = { ...server, command: desired.command, args: [...desired.args, ...tail] };
  const key = mcpKey(host);
  data[key] = { ...servers, [SERVER]: next };
  // Two field edits, not a whole-document rewrite: this file is the user's, and the sibling path
  // (refreshOmpProfile) is reached through the same comment-preserving editor.
  let before: string;
  try {
    before = fs.readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  const edited = editJsonc(file, data, (text) => {
    const withCommand = splicePath(text, [key, SERVER, 'command'], next.command);
    // The user's own flags keep their text and comments: only the head of the array is rewritten.
    return withCommand === null ? null : spliceStringArrayPrefix(withCommand, [key, SERVER, 'args'], next.args);
  });
  if (edited === null) return false;
  // A build now rewrites a file a running agent reads, so the swap is a rename, not a truncate.
  return writeMcpEdits([{ file, before, next: edited }]);
}

function refreshOmpProfile(file: string): boolean {
  const data = readJson(file);
  if (!data) return false;
  const server = serverMap('omp', data).tersio;
  const args = ownedOmpArgs(server);
  if (!args) return true;
  const { rest, tail } = splitProfile(args);
  const profile = ompMcpProfile();
  if (profile === null) return true;
  const nextProfile = `--tersio-omp-profile=${profile}`;
  // Exactly one tail, last: a hand edit can leave the old one before a flag, and appending a
  // second one there would keep the stale profile too.
  if (tail.length === 1 && tail[0] === nextProfile && args.at(-1) === nextProfile) return true;
  const nextArgs = [...rest, nextProfile];
  (server as Record<string, unknown>).args = nextArgs;
  // A tail edit keeps the comments a caller wrote in the array. Only a tail stranded before a
  // flag cannot be expressed as a tail edit, and that one case rebuilds the whole array.
  // More than one selector means an earlier one is stranded, whatever the last element is.
  const stranded = tail.length > 0 && (tail.length !== 1 || args.at(-1) !== tail[0]);
  const argsPath = ['mcpServers', SERVER, 'args'];
  const next = editJsonc(file, data, (text) => {
    if (!stranded) return spliceStringArrayTail(text, argsPath, tail[0] ?? null, nextProfile);
    // A stranded or duplicate selector is removed in place and the fresh one appended, so a
    // hand-edited array keeps the comments between its elements.
    let edited: string | null = text;
    for (const stale of tail) edited = edited === null ? null : withoutStringArrayValue(edited, argsPath, stale);
    return (edited === null ? null : spliceStringArrayTail(edited, argsPath, null, nextProfile))
      ?? splicePath(text, argsPath, nextArgs);
  });
  return next !== null && writeIfChanged(file, next);
}

/** Adds Tersio's MCP server and leaves other servers alone. */
export function ensureTersioMcp(host: string): boolean {
  if (hostCap(host)?.mcp === 'plugin') return tersioMcpConfigured(host);
  const file = mcpFile(host);
  if (!file) return false;
  const state = mcpState(host);
  if (!state) return false;
  // An existing entry stays untouched here; the installer can repoint recognised launchers.
  if (state.present) return host === 'omp' ? refreshOmpProfile(file) : true;
  const data = readJson(file, host === 'opencode');
  if (!data) return false;
  const servers = serverMap(host, data);
  servers[SERVER] = entry(host);
  data[mcpKey(host)] = servers;
  if (!isJsonc(file) && (host !== 'opencode' || !fs.existsSync(file)))
    return writeIfChanged(file, `${JSON.stringify(data, null, 2)}\n`);
  const key = mcpKey(host);
  const next = editJsonc(file, data, (text) => {
    if (host === 'opencode' && !text.trim()) return `${JSON.stringify(data, null, 2)}\n`;
    // An existing block is edited entry by entry so the comments inside it survive.
    return findTopLevelKey(text, key)
      ? spliceNestedKey(text, key, SERVER, servers[SERVER])
      : spliceTopLevelKey(text, key, { [SERVER]: servers[SERVER] });
  });
  return next !== null && writeIfChanged(file, next);
}

function writeMcpEdits(edits: Array<{ file: string; before: string; next: string }>): boolean {
  const staged: Array<{ file: string; before: string; next: string; dir: string; committed: boolean; keep: boolean }> = [];
  try {
    for (const edit of edits) {
      const file = realpathSync(edit.file);
      const duplicate = staged.find((item) => item.file === file);
      if (duplicate) {
        if (duplicate.before !== edit.before || duplicate.next !== edit.next) throw new Error('conflicting MCP edits');
        continue;
      }
      const dir = fs.mkdtempSync(path.join(path.dirname(file), '.tersio-mcp-'));
      staged.push({ ...edit, file, dir, committed: false, keep: false });
      fs.copyFileSync(file, path.join(dir, 'original'));
      if (fs.readFileSync(path.join(dir, 'original'), 'utf8') !== edit.before) throw new Error('MCP config changed');
      fs.copyFileSync(path.join(dir, 'original'), path.join(dir, 'next'));
      fs.writeFileSync(path.join(dir, 'next'), edit.next, 'utf8');
    }
    for (const item of staged) {
      if (fs.readFileSync(item.file, 'utf8') !== item.before) throw new Error('MCP config changed');
    }
    for (const item of staged) {
      if (fs.readFileSync(item.file, 'utf8') !== item.before) throw new Error('MCP config changed');
      fs.renameSync(path.join(item.dir, 'next'), item.file);
      item.committed = true;
    }
    return true;
  } catch {
    for (const item of staged.toReversed()) {
      if (!item.committed) continue;
      try {
        if (fs.readFileSync(item.file, 'utf8') !== item.next) throw new Error('MCP config changed');
        fs.renameSync(path.join(item.dir, 'original'), item.file);
      } catch {
        item.keep = true;
        console.error(`Could not restore ${item.file}; the original is saved at ${path.join(item.dir, 'original')}`);
      }
    }
    return false;
  } finally {
    for (const item of staged) {
      if (!item.keep) {
        try {
          fs.rmSync(item.dir, { recursive: true, force: true });
        } catch {
          console.error(`Could not remove temporary MCP files at ${item.dir}`);
        }
      }
    }
  }
}

/** Removes Tersio's entries; other server configs survive. */
export function removeTersioMcp(host: string): boolean {
  const state = mcpState(host);
  if (!state?.present) return false;
  const edits: Array<{ file: string; before: string; next: string }> = [];
  for (const file of mcpFiles(host).toReversed()) {
    if (!fs.existsSync(file)) continue;
    let before: string;
    try {
      before = fs.readFileSync(file, 'utf8');
    } catch {
      return false;
    }
    if (host === 'opencode' && !before.trim()) continue;
    const data = parseJson(before);
    if (!data) return false;
    const servers = serverMap(host, data);
    if (!Object.hasOwn(servers, SERVER)) continue;
    delete servers[SERVER];
    const next = host === 'opencode' || isJsonc(file)
      ? spliceNestedKey(before, mcpKey(host), SERVER, null)
      : `${JSON.stringify(data, null, 2)}\n`;
    if (next === null || !isDeepStrictEqual(parseJson(next), data)) return false;
    edits.push({ file, before, next });
  }
  return edits.length > 0 && writeMcpEdits(edits);
}

/** Where the entry lives, for a dashboard or a doctor row. */
export function tersioMcpFile(host: string, missingPath?: string): string | null {
  const state = mcpState(host);
  if (missingPath && state?.server && typeof state.server === 'object' && !Array.isArray(state.server)) {
    const { command, args } = state.server as { command?: unknown; args?: unknown };
    if (command === missingPath || (Array.isArray(command) && (command[0] === missingPath || command[1] === missingPath)))
      return state.commandSource;
    if (Array.isArray(args) && args[0] === missingPath) return state.argsSource;
  }
  return state?.source ?? mcpFile(host);
}

/** Every host an MCP reader should name, in the order the host table declares them. */
export function tersioMcpHosts(): string[] {
  return Object.keys(HOST_CAPS);
}
