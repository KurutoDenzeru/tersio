// Headroom's durable agent integration readers and OMP route restoration.
// Nothing here starts a proxy; headroom's own install does that.
import fs from 'node:fs';
import path from 'node:path';
import { homeDir, ompAgentDataDir, ompAgentDir as resolveOmpAgentDir, ompHostModelsDb, tersioHome } from './utils.ts';
import { hostCap, opencodeConfigDir } from './host-caps.ts';
import { sqliteRead } from './sqlite.ts';

/** Headroom's default proxy port, written into the durable config of the tools its init omits. */
export const HEADROOM_PORT = 8787;

/** Port a session bridge yields to when the durable proxy claims the shared one. */
export const OMP_DASHBOARD_PORT = 8790;

export function ompDashboardPort(exclude?: number): number {
  const raw = process.env.TERSIO_OMP_HEADROOM_DASHBOARD_PORT;
  const configured = raw === undefined ? Number.NaN : Number(raw);
  const first = Number.isInteger(configured) && configured > 0 && configured < 65_536 ? configured : OMP_DASHBOARD_PORT;
  // The dashboard must never take the port the durable proxy owns, whatever the overrides say.
  for (let port = first; port < Math.min(first + 16, 65_536); port += 1) {
    if (port !== exclude) return port;
  }
  return first;
}

/** A proxy start leaves this claim so a session bridge on the shared port steps aside. */
export function headroomProxyClaimFile(): string {
  return path.join(tersioHome(), 'headroom-proxy-request');
}

export function claimHeadroomProxyPort(port: number): void {
  try {
    fs.mkdirSync(path.dirname(headroomProxyClaimFile()), { recursive: true });
    fs.writeFileSync(headroomProxyClaimFile(), `${process.pid}:${port}:${Date.now()}`);
  } catch {
    /* a claim that will not write only leaves the bridge where it is */
  }
}

export function releaseHeadroomProxyPort(): void {
  try {
    fs.rmSync(headroomProxyClaimFile(), { force: true });
  } catch {
    /* best effort */
  }
}

/**
 * True while the claiming process is alive, the claim names `port`, and it is recent: a crashed
 * start leaves a stale claim that cannot demote the bridge, another port is not this bridge's, and
 * an old claim whose pid was reused cannot pass for the starter.
 */
const CLAIM_MAX_AGE_MS = 120_000;

export function headroomProxyPortClaimed(port: number): boolean {
  try {
    const [rawPid, rawPort, rawAt] = fs.readFileSync(headroomProxyClaimFile(), 'utf8').split(':');
    const pid = Number(rawPid);
    const at = Number(rawAt);
    if (!Number.isSafeInteger(pid) || pid <= 0 || Number(rawPort) !== port) return false;
    if (!Number.isFinite(at) || Date.now() - at > CLAIM_MAX_AGE_MS) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Session-gateway children live beside the durable proxy; a file names them so a start ignores them. */
function sessionChildFile(): string {
  return path.join(tersioHome(), 'headroom-session-children');
}

export function registerSessionGatewayChild(pid: number): void {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  try {
    fs.mkdirSync(tersioHome(), { recursive: true });
    fs.appendFileSync(sessionChildFile(), `${pid}\n`);
  } catch {
    /* an unrecorded child can only make a later start refuse, never kill anything */
  }
}

export function unregisterSessionGatewayChild(pid: number): void {
  try {
    const kept = fs.readFileSync(sessionChildFile(), 'utf8').split('\n').filter((line) => line.trim() && Number(line) !== pid);
    if (kept.length) fs.writeFileSync(sessionChildFile(), `${kept.join('\n')}\n`);
    else fs.rmSync(sessionChildFile(), { force: true });
  } catch {
    /* already gone */
  }
}

/** Live pids of session gateways this machine started; dead entries are dropped as they are read. */
export function sessionGatewayChildPids(): number[] {
  let lines: string[];
  try {
    lines = fs.readFileSync(sessionChildFile(), 'utf8').split('\n');
  } catch {
    return [];
  }
  const alive: number[] = [];
  for (const line of lines) {
    const pid = Number(line.trim());
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    try {
      process.kill(pid, 0);
      alive.push(pid);
    } catch {
      /* a child that ended needs no exclusion */
    }
  }
  if (alive.length !== lines.filter((line) => line.trim()).length) {
    try {
      if (alive.length) fs.writeFileSync(sessionChildFile(), `${alive.join('\n')}\n`);
      else fs.rmSync(sessionChildFile(), { force: true });
    } catch {
      /* the next read prunes again */
    }
  }
  return alive;
}

/** The URL every reader and writer uses; the override keeps tests and alternate installs off the default port. */
export function headroomProxyUrl(): string {
  return (process.env.TERSIO_HEADROOM_PROXY_URL ?? `http://127.0.0.1:${HEADROOM_PORT}/`).trim();
}

/** The upstream Headroom's saved deployment forwards to, or null when no manifest names one. */
export function headroomProxyUpstream(
  api: string,
  home: string = homeDir(),
  port: number = headroomProxyPort(),
): string | null {
  const dir = path.join(home, '.headroom', 'deploy');
  let profiles: string[];
  try {
    profiles = fs.readdirSync(dir);
  } catch {
    return null;
  }
  let newest: { updated: string; manifest: Record<string, unknown> } | null = null;
  for (const profile of profiles) {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, profile, 'manifest.json'), 'utf8')) as Record<
        string,
        unknown
      >;
      // shortcut: port-less profiles map to the default port, upgrade when Headroom writes their port.
      const manifestPort = manifest.port === undefined ? HEADROOM_PORT : manifest.port;
      if (manifestPort !== port) continue;
      const updated =
        typeof manifest.updated_at === 'string'
          ? manifest.updated_at
          : typeof manifest.created_at === 'string'
            ? manifest.created_at
            : '';
      if (!newest || updated > newest.updated) newest = { updated, manifest };
    } catch {
      /* a broken profile cannot name an upstream */
    }
  }
  if (!newest) return null;
  const env =
    newest.manifest.base_env && typeof newest.manifest.base_env === 'object'
      ? (newest.manifest.base_env as Record<string, unknown>)
      : {};
  const args = Array.isArray(newest.manifest.proxy_args)
    ? newest.manifest.proxy_args.filter((arg): arg is string => typeof arg === 'string')
    : [];
  const anthropic = /anthropic/i.test(api);
  const flag = anthropic ? '--anthropic-api-url' : '--openai-api-url';
  const envKey = anthropic ? 'ANTHROPIC_TARGET_API_URL' : 'OPENAI_TARGET_API_URL';
  const at = args.indexOf(flag);
  const fromArgs = at >= 0 ? args[at + 1] : null;
  const fromEnv = typeof env[envKey] === 'string' ? (env[envKey] as string) : null;
  return fromArgs || fromEnv || null;
}

/** The API dialects headroom forwards, each to its own upstream. */
export type UpstreamDialect = 'anthropic' | 'openai';
export const UPSTREAM_DIALECTS: readonly UpstreamDialect[] = ['anthropic', 'openai'];
export const HEADROOM_UPSTREAM_FLAG: Record<UpstreamDialect, string> = {
  anthropic: '--anthropic-api-url',
  openai: '--openai-api-url',
};
export const HEADROOM_UPSTREAM_ENV: Record<UpstreamDialect, string> = {
  anthropic: 'ANTHROPIC_TARGET_API_URL',
  openai: 'OPENAI_TARGET_API_URL',
};
/** Where headroom forwards a dialect whose flag is absent: the vendor's public API. */
const HEADROOM_PUBLIC_UPSTREAM: Record<UpstreamDialect, string> = {
  anthropic: 'https://api.anthropic.com',
  openai: 'https://api.openai.com',
};

/** The upstream per dialect; an absent dialect is one the request does not need the proxy to know. */
export type HeadroomUpstreams = Partial<Record<UpstreamDialect, string>>;

/** The dialects a set of upstreams names, in flag order. */
export function upstreamEntries(upstreams: HeadroomUpstreams): Array<[UpstreamDialect, string]> {
  const out: Array<[UpstreamDialect, string]> = [];
  for (const dialect of UPSTREAM_DIALECTS) {
    const url = upstreams[dialect];
    if (url) out.push([dialect, url]);
  }
  return out;
}

/** The upstream a running proxy forwards a dialect to: its flag, or headroom's public default when the flag is absent. */
export function liveUpstream(live: HeadroomUpstreams, dialect: UpstreamDialect): string {
  return live[dialect] ?? HEADROOM_PUBLIC_UPSTREAM[dialect];
}

/** The same upstream, path included: a proxy pointed at another provider must not take this route. */
export function sameUpstream(a: string, b: string): boolean {
  try {
    const left = new URL(a);
    const right = new URL(b);
    return left.origin === right.origin && left.pathname.replace(/\/+$/, '') === right.pathname.replace(/\/+$/, '');
  } catch {
    return a.replace(/\/+$/, '') === b.replace(/\/+$/, '');
  }
}

/**
 * The dialects whose live upstream is not the wanted one. No live reading proves nothing, so every
 * wanted dialect counts as a mismatch.
 */
export function upstreamMismatches(wanted: HeadroomUpstreams, live: HeadroomUpstreams | null): UpstreamDialect[] {
  return upstreamEntries(wanted)
    .filter(([dialect, url]) => !live || !sameUpstream(liveUpstream(live, dialect), url))
    .map(([dialect]) => dialect);
}

/** The port the rest of the system must write into a durable config. */
export function headroomProxyPort(proxyUrl: string = headroomProxyUrl()): number {
  try {
    const port = new URL(proxyUrl).port;
    if (port) return Number(port);
  } catch {
    /* an invalid override falls back to headroom's default */
  }
  return HEADROOM_PORT;
}

/** The Tersio hosts headroom can route, with a writer or a hand-set provider endpoint. */
export function headroomHostSupported(host: string): boolean {
  return hostCap(host)?.headroom === true;
}

/** True when the host's provider block lives in a file Tersio writes itself. */
export function headroomHostDurable(host: string): boolean {
  return hostCap(host)?.headroomDurable === true;
}

/** omp's agent state directory, honoring the relocation variable headroom's own helper reads. */
export function ompAgentDir(): string {
  const dir = resolveOmpAgentDir();
  if (dir === null) throw new Error('Invalid OMP profile');
  return dir;
}

/** omp's provider registry. */
export function ompModelsFile(): string {
  return path.join(ompAgentDir(), 'models.yml');
}

/** Every OMP profile's model files, including a relocated active default profile. */
export function ompProfileModelsFiles(): string[] {
  const active = resolveOmpAgentDir();
  if (!active) throw new Error('Invalid OMP profile');
  const root = path.join(homeDir(), process.env.PI_CONFIG_DIR || '.omp');
  const profilesDir = path.join(root, 'profiles');
  const dirs = new Set([active, path.join(root, 'agent')]);
  try {
    for (const entry of fs.readdirSync(profilesDir, { withFileTypes: true })) {
      if (entry.isDirectory() || entry.isSymbolicLink()) dirs.add(path.join(profilesDir, entry.name, 'agent'));
    }
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
  return [...dirs].flatMap((dir) =>
    ['models.yml', 'models.yaml', 'models.json', 'models.jsonc'].map((name) => path.join(dir, name)),
  );
}

/** Match proxy URLs even in inactive providers and fallback entries. */
export function configReferencesHeadroomProxy(text: string, port: number = headroomProxyPort()): boolean {
  const withoutComments = text.replace(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|https?:\/\/[^\s"'`,}#]+|\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)/g,
    (token) => token.startsWith('//') || token.startsWith('/*') ? '' : token,
  );
  for (const line of withoutComments.replace(/\\\//g, '/').split(/\r?\n/)) {
    const code = line.replace(/\s+#.*$/, '');
    if (code.trimStart().startsWith('#')) continue;
    for (const match of code.matchAll(/https?:\/\/[^\s"'`,}#]+/g)) {
      if (pointsToProxy(match[0], port)) return true;
    }
  }
  return false;
}

/** Files that still name the shared proxy, including inactive providers and fallback models. */
export function ompRoutedModelsFiles(port: number = headroomProxyPort()): string[] {
  return ompProfileModelsFiles().filter((file) => {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
      throw error;
    }
    return configReferencesHeadroomProxy(text, port);
  });
}


/** omp's model cache: the catalog it resolves a selector against, including its built-in providers. */
export function ompModelsDb(): string {
  return ompHostModelsDb() ?? path.join(ompAgentDataDir(ompAgentDir()), 'models.db');
}

/** omp's `modelRoles` registry, which names the model each role runs. */
export function ompConfigFile(): string {
  return path.join(ompAgentDir(), 'config.yml');
}

/** omp's default role, with the effort suffix kept for display. */
export function defaultOmpModel(text: string): string | null {
  const block = text.match(/^modelRoles:\s*\n((?:[ \t]+[^\n]*\n?)+)/m)?.[1] ?? '';
  const match = block.match(/^[ \t]+default:\s*(.+?)\s*$/m);
  if (!match) return null;
  const value = match[1]!.trim();
  return (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))
    ? value.slice(1, -1)
    : value;
}

export interface OmpCachedEndpoint {
  provider: string;
  api: string;
  baseUrl: string;
}

/** The endpoint omp's own model cache records for a selector: the provider a fresh session will call. */
export function ompCachedEndpoint(model: string): OmpCachedEndpoint | null {
  const bare = model.replace(/:[^:]+$/, '');
  const slash = bare.indexOf('/');
  const provider = slash > 0 ? bare.slice(0, slash) : '';
  if (!provider) return null;
  const id = bare.slice(provider.length + 1);
  let raw: string;
  try {
    const safe = provider.replace(/[^A-Za-z0-9._-]/g, '');
    raw = sqliteRead(ompModelsDb(), `select models from model_cache where provider_id = '${safe}'`).trim();
  } catch {
    return null;
  }
  if (!raw) return null;
  let catalog: unknown;
  try {
    catalog = JSON.parse(raw.split('\t')[0]!);
  } catch {
    return null;
  }
  if (!Array.isArray(catalog)) return null;
  for (const entry of catalog) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const entryId = typeof record.id === 'string' ? record.id : '';
    const selector = typeof record.selector === 'string' ? record.selector : '';
    if (entryId !== id && entryId !== bare && selector !== bare) continue;
    const baseUrl = typeof record.baseUrl === 'string' ? record.baseUrl : '';
    if (!baseUrl) continue;
    return { provider, api: typeof record.api === 'string' ? record.api : 'openai-completions', baseUrl };
  }
  return null;
}


/** OpenCode's config; the first that exists wins, matching headroom's own lookup order. */
export function opencodeConfigFiles(): string[] {
  const dir = opencodeConfigDir();
  return [path.join(dir, 'opencode.json'), path.join(dir, 'opencode.jsonc')];
}



function loopbackHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

/** Both API roots belong to the same proxy; a mixed-dialect provider may legitimately use /v1. */
function pointsToProxy(baseUrl: string, port: number): boolean {
  try {
    const url = new URL(baseUrl);
    const urlPort = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    return loopbackHost(url.hostname) && (urlPort === port || urlPort === HEADROOM_PORT);
  } catch {
    return false;
  }
}

interface OmpProviderBlock {
  name: string;
  baseUrl: string;
  marker: string;
  baseLine: number;
  markerLine: number | null;
}


export function isHeadroomCompatibleApi(api: string): boolean {
  return api === 'anthropic-messages' || api === 'openai-completions' || api === 'openai-responses' || api === 'openai-codex-responses';
}

/** The provider blocks in omp's models.yml, with line numbers for a surgical baseUrl rewrite. */
function ompProviderBlocks(text: string): OmpProviderBlock[] {
  const lines = text.split(/\r?\n/);
  const blocks: OmpProviderBlock[] = [];
  let current: OmpProviderBlock | null = null;
  const finish = (): void => {
    if (current) blocks.push(current);
    current = null;
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const indent = line.length - line.trimStart().length;
    if (indent === 2 && /^[^:\s][^:]*:\s*$/.test(line.trim())) {
      finish();
      current = {
        name: line.trim().slice(0, -1),
        baseUrl: '',
        marker: '',
        baseLine: -1,
        markerLine: null,
      };
      continue;
    }
    if (!current || indent !== 4) continue;
    const trimmed = line.trim();
    if (trimmed.startsWith('baseUrl:')) {
      current.baseUrl = trimmed
        .slice(8)
        .trim()
        .replace(/^['"]|['"]$/g, '');
      current.baseLine = i;
    } else if (/^(?:#\s*)?tersio-headroom-upstream:/.test(trimmed)) {
      current.marker = trimmed.replace(/^(?:#\s*)?tersio-headroom-upstream:\s*/, '').replace(/^['"]|['"]$/g, '');
      current.markerLine = i;
    }
  }
  finish();
  return blocks;
}

/** The provider names `models.yml` defines, so a caller can tell a configured block from omp's built-in one. */
export function ompProviderNames(text: string): Set<string> {
  return new Set(ompProviderBlocks(text).map((block) => block.name));
}


/**
 * Put back the endpoints Tersio moved in omp's models file and drop the markers it wrote. Only a line
 * still pointing at this proxy is restored, so a provider the user changed afterwards is left alone.
 */
export function restoreOmpGateway(port: number = headroomProxyPort(), file?: string): boolean {
  let text: string;
  let target: string;
  try {
    target = file ?? ompModelsFile();
    text = fs.readFileSync(target, 'utf8');
  } catch {
    return false;
  }
  const lines = text.split(/\r?\n/);
  const drop = new Set<number>();
  let changed = false;
  for (const block of ompProviderBlocks(text)) {
    if (!block.marker || block.markerLine === null || block.baseLine < 0) continue;
    if (!/^http:\/\//i.test(block.baseUrl) || !pointsToProxy(block.baseUrl, port)) continue;
    const indent = lines[block.baseLine]!.match(/^\s*/)?.[0] ?? '    ';
    lines[block.baseLine] = `${indent}baseUrl: ${block.marker}`;
    drop.add(block.markerLine);
    // A model endpoint is restored only when its own marker proves Tersio moved it.
    for (let i = block.baseLine + 1; i < lines.length; i += 1) {
      const raw = lines[i]!;
      const trimmed = raw.trim();
      if (trimmed !== '' && raw.length - raw.trimStart().length <= 2) break;
      if (!trimmed.startsWith('baseUrl:')) continue;
      const marker = lines[i - 1]?.trim().match(/^# tersio-headroom-upstream:\s*(.+)$/)?.[1];
      const current = trimmed.slice('baseUrl:'.length).trim().replace(/^['"]|['"]$/g, '');
      if (marker && /^http:\/\//i.test(current) && pointsToProxy(current, port)) {
        lines[i] = `${raw.match(/^\s*/)?.[0] ?? '      '}baseUrl: ${marker}`;
        drop.add(i - 1);
      }
    }
    changed = true;
  }
  if (!changed) return false;
  try {
    fs.writeFileSync(target, lines.filter((_, index) => !drop.has(index)).join('\n'), 'utf8');
    return true;
  } catch {
    return false;
  }
}


