// One MCP server for every Tersio host. Retrieval, modes, and stats live in `tersio mcp`; no
// second Headroom MCP entry is installed.

import fs, {realpathSync} from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {fileURLToPath} from 'node:url';
import {HOST_CAPS, hostCap} from './host-caps.ts';
import {findTopLevelKey, spliceNestedKey, spliceTopLevelKey} from './jsonc-edit.ts';
import {findPackageRoot, ompMcpProfile, resolveHostBinary} from './utils.ts';

export { spliceTopLevelKey } from './jsonc-edit.ts';

const SERVER = 'tersio';
const IS_WINDOWS = process.platform === 'win32';

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const stripped = text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (part) =>
      part.startsWith('"') ? part : ' ',
    );
    const parsed: unknown = JSON.parse(stripped.replace(/"(?:\\.|[^"\\])*"|,\s*(?=[}\]])/g, (part) =>
      part.startsWith('"') ? part : '',
    ));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function readJson(file: string): Record<string, unknown> | null {
  if (!fs.existsSync(file)) return {};
  try {
    return parseJson(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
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
    const data = readJson(file);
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
  const entry = server && typeof server === 'object' && !Array.isArray(server)
    ? server as Record<string, unknown>
    : null;
  const disabledByList = Array.isArray(disabledServers) && disabledServers.includes(SERVER);
  const enabledByList = Array.isArray(enabledServers) && enabledServers.includes(SERVER);
  const disabled = present && (disabledByList || (entry?.enabled === false && !enabledByList));
  return {
    server,
    present,
    disabled,
    source: disabledByList ? disabledSource : disabled ? enabledSource : source,
    commandSource,
    argsSource,
  };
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

/** Adds Tersio's MCP server and leaves other servers alone. */
export function ensureTersioMcp(host: string): boolean {
  if (hostCap(host)?.mcp === 'plugin') return tersioMcpConfigured(host);
  const file = mcpFile(host);
  if (!file) return false;
  const state = mcpState(host);
  if (!state) return false;
  if (state.present) return true;
  const data = readJson(file);
  if (!data) return false;
  const servers = serverMap(host, data);
  servers[SERVER] = entry(host);
  data[mcpKey(host)] = servers;
  if (!isJsonc(file) && (host !== 'opencode' || !fs.existsSync(file)))
    return writeIfChanged(file, `${JSON.stringify(data, null, 2)}\n`);
  const key = mcpKey(host);
  const next = editJsonc(file, data, (text) => {
    // An existing block is edited entry by entry so the comments inside it survive.
    return findTopLevelKey(text, key)
      ? spliceNestedKey(text, key, SERVER, servers[SERVER])
      : spliceTopLevelKey(text, key, { [SERVER]: servers[SERVER] });
  });
  return next !== null && writeIfChanged(file, next);
}

/** Removes Tersio's entries; other server configs survive. */
export function removeTersioMcp(host: string): boolean {
  const state = mcpState(host);
  if (!state?.present) return false;
  const edits: Array<{ file: string; next: string }> = [];
  for (const file of mcpFiles(host).toReversed()) {
    const data = readJson(file);
    if (!data) return false;
    const servers = serverMap(host, data);
    if (!Object.hasOwn(servers, SERVER)) continue;
    delete servers[SERVER];
    const next = host === 'opencode' || isJsonc(file)
      ? editJsonc(file, data, (text) => spliceNestedKey(text, mcpKey(host), SERVER, null))
      : `${JSON.stringify(data, null, 2)}\n`;
    if (next === null) return false;
    edits.push({ file, next });
  }
  return edits.every(({ file, next }) => writeIfChanged(file, next));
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
