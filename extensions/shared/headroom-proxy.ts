// Headroom's durable agent integrations: the config writers its own `init` does not cover, plus the
// omp model route. Nothing here starts a proxy; headroom's own install does that.
import fs from 'node:fs';
import path from 'node:path';
import {homeDir, ompAgentDataDir, ompAgentDir as resolveOmpAgentDir, ompHostModelsDb} from './utils.ts';
import {hostCap} from './host-caps.ts';
import {sqliteRead} from './sqlite.ts';

/** Headroom's default proxy port, written into the durable config of the tools its init omits. */
export const HEADROOM_PORT = 8787;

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
  for (const line of text.replace(/\\\//g, '/').split(/\r?\n/)) {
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

/** Create a minimal models.yml when omp has none, so headroom routing has a file to write into. */
export function ensureOmpModelsFile(): string {
  const file = ompModelsFile();
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const scaffold = 'providers:\n';
  try {
    fs.writeFileSync(file, scaffold, { flag: 'wx', encoding: 'utf8' });
    return scaffold;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      return fs.readFileSync(file, 'utf8');
    }
    throw err;
  }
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

/** Resolves the default endpoint for an entire provider directly from omp's model cache. */
export function ompCachedProviderEndpoint(provider: string): OmpCachedEndpoint | null {
  const safe = provider.replace(/[^A-Za-z0-9._-]/g, '');
  if (!safe) return null;
  let raw: string;
  try {
    raw = sqliteRead(
      ompModelsDb(),
      `select provider_id, models from model_cache where provider_id = '${safe}' or provider_id like '${safe}:%' order by case when provider_id = '${safe}' then 0 else 1 end, provider_id`,
    ).trim();
  } catch {
    return null;
  }
  if (!raw) return null;
  for (const row of raw.split(/\r?\n/)) {
    const parts = row.split('\t');
    const matchedProviderId = parts.length > 1 ? parts[0] : '';
    if (matchedProviderId && matchedProviderId !== safe && !matchedProviderId.startsWith(`${safe}:`)) continue;
    const catalogJson = parts.length > 1 ? parts[1] : parts[0];
    try {
      const catalog: unknown = JSON.parse(catalogJson ?? '');
      if (!Array.isArray(catalog)) continue;
      for (const entry of catalog) {
        if (!entry || typeof entry !== 'object') continue;
        const baseUrl = 'baseUrl' in entry && typeof entry.baseUrl === 'string' ? entry.baseUrl : '';
        if (!baseUrl || pointsToProxy(baseUrl, headroomProxyPort())) continue;
        const api = 'api' in entry && typeof entry.api === 'string' ? entry.api : 'openai-completions';
        return { provider, api, baseUrl };
      }
    } catch {
      /* another catalog snapshot may still contain the original endpoint */
    }
  }
  return null;
}

/** OpenCode's config; the first that exists wins, matching headroom's own lookup order. */
export function opencodeConfigFiles(): string[] {
  return [
    path.join(homeDir(), '.config', 'opencode', 'opencode.json'),
    path.join(homeDir(), '.config', 'opencode', 'opencode.jsonc'),
  ];
}

export interface OmpGatewayRoute {
  provider: string;
  baseUrl: string;
  /** The active role's model, whose own endpoint beats the provider's when it names one. */
  model: string | null;
}

/** Returns true when a provider offers models under more than one API dialect. */
export function ompProviderIsMultiDialect(provider: string): boolean {
  const safe = provider.replace(/[^A-Za-z0-9._-]/g, '');
  if (!safe) return false;
  try {
    const raw = sqliteRead(
      ompModelsDb(),
      `select models from model_cache where provider_id = '${safe}' or provider_id like '${safe}:%' limit 1`,
    ).trim();
    if (!raw) return false;
    const parts = raw.split('\t');
    const catalogJson = parts.length > 1 ? parts[1] : parts[0];
    if (!catalogJson) return false;
    const catalog = JSON.parse(catalogJson);
    if (!Array.isArray(catalog)) return false;
    const apis = new Set(catalog.map((m) => (typeof m?.api === 'string' ? m.api : '')));
    apis.delete('');
    return apis.size > 1;
  } catch {
    return false;
  }
}

function loopbackHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

/** Both API roots belong to the same proxy; a mixed-dialect provider may legitimately use /v1. */
function pointsToProxy(baseUrl: string, port: number): boolean {
  try {
    const url = new URL(baseUrl);
    return loopbackHost(url.hostname) && Number(url.port || 80) === port;
  } catch {
    return false;
  }
}

interface OmpProviderBlock {
  name: string;
  api: string;
  baseUrl: string;
  marker: string;
  /** The ids the block lists, so a role's model finds its own provider. */
  models: string[];
  baseLine: number;
  markerLine: number | null;
}

/** The path an API expects after the proxy root: Anthropic and Google Antigravity clients use root, OpenAI /v1. */
function proxyApiPath(api: string): '' | '/v1' {
  return /anthropic|google-gemini-cli/i.test(api) ? '' : '/v1';
}

export function isHeadroomCompatibleApi(api: string): boolean {
  return /anthropic|openai/i.test(api);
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
        api: '',
        baseUrl: '',
        marker: '',
        models: [],
        baseLine: -1,
        markerLine: null,
      };
      continue;
    }
    // A model entry may sit at the provider's own indent, so a list item counts as one.
    if (current && (indent > 4 || line.trimStart().startsWith('- '))) {
      const match = line
        .trim()
        .replace(/^-\s*/, '')
        .match(/^id:\s*(.+)$/);
      if (match) current.models.push(match[1]!.trim().replace(/^['"]|['"]$/g, ''));
      continue;
    }
    if (!current || indent !== 4) continue;
    const trimmed = line.trim();
    if (trimmed.startsWith('api:')) current.api = trimmed.slice(4).trim();
    else if (trimmed.startsWith('baseUrl:')) {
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

/** The block that lists the role's model, so a model id without a provider prefix still resolves. */
function ompModelProvider(blocks: OmpProviderBlock[], model: string | null): string {
  if (!model) return '';
  const prefixed = blocks.find((block) => model.startsWith(`${block.name}/`));
  const ids = new Set([model, model.replace(/:[^:]+$/, '')]);
  if (prefixed) {
    const rest = model.slice(prefixed.name.length + 1);
    ids.add(rest);
    ids.add(rest.replace(/:[^:]+$/, ''));
  }
  const owner = blocks.find((block) => block.models.some((id) => ids.has(id)));
  return owner ? owner.name : prefixed ? prefixed.name : '';
}

/** The API a block speaks; the official Anthropic block may omit it, and cached providers resolve from the catalog. */
function ompBlockApi(block: { name: string; api: string }): string {
  if (block.api) return block.api;
  const cached = ompCachedProviderEndpoint(block.name)?.api;
  if (cached) return cached;
  return block.name === 'anthropic' ? 'anthropic-messages' : '';
}

/** The local gateway the active model uses, or a route Tersio already wrote. */
export function readOmpGateway(port: number = HEADROOM_PORT): OmpGatewayRoute | null {
  let blocks: OmpProviderBlock[];
  let model: string | null = null;
  try {
    blocks = ompProviderBlocks(fs.readFileSync(ompModelsFile(), 'utf8'));
    try {
      model = defaultOmpModel(fs.readFileSync(ompConfigFile(), 'utf8'));
    } catch {
      /* no config */
    }
  } catch {
    return null;
  }
  // The role's own provider carries the traffic, so another local gateway is left alone.
  const active = ompModelProvider(blocks, model);
  const ordered = [
    ...blocks.filter((block) => block.name === active),
    ...blocks.filter((block) => block.name !== active),
  ];
  for (const block of ordered) {
    const api = ompBlockApi(block);
    const proxy = `http://127.0.0.1:${port}${proxyApiPath(api)}`;
    if (block.marker && block.baseUrl === proxy) {
      return { provider: block.name, baseUrl: block.marker, model };
    }
    if ((!isHeadroomCompatibleApi(api) && !/^(?:openai|anthropic)/.test(api)) || !block.baseUrl) continue;
    try {
      const url = new URL(block.baseUrl);
      if (!loopbackHost(url.hostname) || Number(url.port || 80) === port) continue;
      return { provider: block.name, baseUrl: block.baseUrl, model };
    } catch {
      /* not a URL: leave it alone */
    }
  }
  return null;
}

/**
 * The endpoint omp's provider forwards to: the marker Tersio wrote once the provider is routed, else the
 * block's own endpoint. A provider with no block takes omp's catalog endpoint.
 */
export function ompProviderUpstream(
  provider: string,
  port: number = HEADROOM_PORT,
  model?: string,
): { api: string; url: string } | null {
  let text = '';
  try {
    text = fs.readFileSync(ompModelsFile(), 'utf8');
  } catch {
    /* no models file: only the catalog can answer */
  }
  const block = ompProviderBlocks(text).find((entry) => entry.name === provider);
  if (!block) {
    const modelEndpoint = model ? ompCachedEndpoint(model) : null;
    const cached =
      modelEndpoint && !pointsToProxy(modelEndpoint.baseUrl, port)
        ? modelEndpoint
        : ompCachedProviderEndpoint(provider);
    return cached ? { api: cached.api, url: cached.baseUrl } : null;
  }
  const api = ompBlockApi(block);
  if (model && block.baseLine >= 0) {
    const lines = text.split(/\r?\n/);
    const line = ompModelBaseLine(lines, block.baseLine, model);
    if (line !== null) {
      const marker = lines[line - 1]?.trim().match(/^# tersio-headroom-upstream:\s*(.+)$/)?.[1];
      const original = (marker ?? lines[line]!.trim().slice('baseUrl:'.length).trim()).replace(/^['"]|['"]$/g, '');
      if (original && !pointsToProxy(original, port)) return { api, url: original };
    }
  }
  // A localhost override without our comment cannot identify its original upstream; recover only
  // from the host's authoritative catalog, never forward the proxy back into itself.
  const cached = ompCachedProviderEndpoint(provider);
  const catalogUrl = cached
    ? ompProviderIsMultiDialect(provider)
      ? cached.baseUrl.replace(/\/v1\/?$/, '')
      : cached.baseUrl
    : '';
  const url = block.marker || (block.baseUrl && !pointsToProxy(block.baseUrl, port) ? block.baseUrl : catalogUrl);
  return url && !pointsToProxy(url, port) ? { api, url } : null;
}

/** The line holding one model's own baseUrl inside the provider block, or null when it names none. */
function ompModelBaseLine(lines: string[], providerLine: number, model: string | null): number | null {
  if (!model) return null;
  const bare = model.slice(model.indexOf('/') + 1);
  const ids = new Set([model, model.replace(/:[^:]+$/, ''), bare, bare.replace(/:[^:]+$/, '')]);
  const ranges: Array<[number, number]> = [];
  let start = -1;
  let end = lines.length;
  for (let i = providerLine + 1; i < lines.length; i += 1) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (trimmed !== '' && raw.length - raw.trimStart().length <= 2) {
      end = i;
      break;
    }
    if (!trimmed.startsWith('- ')) continue;
    if (start >= 0) ranges.push([start, i]);
    start = i;
  }
  if (start >= 0) ranges.push([start, end]);
  // A model block may name its endpoint before its id, so each entry is read whole.
  for (const [from, to] of ranges) {
    let id = '';
    let base = -1;
    for (let i = from; i < to; i += 1) {
      const raw = lines[i]!;
      const trimmed = raw.trim();
      if (!id) {
        const match = trimmed.replace(/^-\s*/, '').match(/^id:\s*(.+)$/);
        if (match) id = match[1]!.trim().replace(/^['"]|['"]$/g, '');
      }
      if (base < 0 && raw.length - raw.trimStart().length > 4 && trimmed.startsWith('baseUrl:')) base = i;
    }
    if (base >= 0 && ids.has(id)) return base;
  }
  return null;
}

/** Point omp's local OpenAI gateway at Headroom; Headroom itself forwards to the recorded URL. */
export function routeOmpGateway(route: OmpGatewayRoute, port: number = HEADROOM_PORT): boolean {
  try {
    const file = ompModelsFile();
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    const block = ompProviderBlocks(lines.join('\n')).find((entry) => entry.name === route.provider);
    if (!block || block.baseLine < 0) return false;
    const api = ompBlockApi(block);
    if (api === 'google-gemini-cli') return false;
    const indent = lines[block.baseLine]!.match(/^\s*/)?.[0] ?? '    ';
    const url = `http://127.0.0.1:${port}${proxyApiPath(api)}`;
    const fresh = block.marker !== route.baseUrl && block.markerLine === null;
    if (fresh) lines.splice(block.baseLine, 0, `${indent}# tersio-headroom-upstream: ${route.baseUrl}`);
    const baseLine = block.baseLine + (fresh ? 1 : 0);
    lines[baseLine] = `${indent}baseUrl: ${url}`;
    // A model entry that names its own endpoint never reaches the provider line, so it moves too.
    const modelLine = ompModelBaseLine(lines, baseLine, route.model);
    if (modelLine !== null) {
      const modelIndent = lines[modelLine]!.match(/^\s*/)?.[0] ?? '      ';
      const original = lines[modelLine]!.trim()
        .slice('baseUrl:'.length)
        .trim()
        .replace(/^['"]|['"]$/g, '');
      const freshModel = original && !pointsToProxy(original, port);
      if (freshModel) lines.splice(modelLine, 0, `${modelIndent}# tersio-headroom-upstream: ${original}`);
      lines[modelLine + (freshModel ? 1 : 0)] = `${modelIndent}baseUrl: ${url}`;
    }
    fs.writeFileSync(file, lines.join('\n'), 'utf8');
    return true;
  } catch {
    return false;
  }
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
    if (!pointsToProxy(block.baseUrl, port)) continue;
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
      if (marker && pointsToProxy(current, port)) {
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

/** Route the providers omp calls across roles and fallbacks; built-in providers with no block get override blocks. */
export function routeOmpDefaultModel(port: number = HEADROOM_PORT): boolean {
  let configText = '';
  try {
    configText = fs.readFileSync(ompConfigFile(), 'utf8');
  } catch {
    return false;
  }
  const defaultModel = defaultOmpModel(configText);
  if (!defaultModel) return false;
  try {
    ensureOmpModelsFile();
  } catch {
    return false;
  }

  // Collect all models referenced across modelRoles and fallback chains, default first
  const models = [defaultModel];
  const matches = configText.matchAll(
    /(?:^|\n)\s*(?:[a-zA-Z0-9_-]+:|-)\s*['"]?([a-zA-Z0-9_-]+\/[a-zA-Z0-9._:/-]+)['"]?/g,
  );
  for (const m of matches) {
    const val = m[1]?.trim();
    if (val && !models.includes(val)) models.push(val);
  }

  let routedAny = false;
  for (const model of models) {
    if (routeOmpModel(model, port)) routedAny = true;
  }
  return routedAny;
}

/** Route any given omp model or provider to Headroom, discovering its endpoint dynamically from the catalog. */
export function routeOmpModel(model: string, port: number = HEADROOM_PORT): boolean {
  const bare = model.replace(/:[^:]+$/, '');
  const slash = bare.indexOf('/');
  let text: string;
  let file: string;
  try {
    file = ompModelsFile();
    text = ensureOmpModelsFile();
  } catch {
    return false;
  }

  const provider = slash > 0 ? bare.slice(0, slash) : bare;
  if (!provider) return false;
  if (ompProviderNames(text).has(provider)) {
    const block = ompProviderBlocks(text).find((b) => b.name === provider);
    if (block && block.baseUrl && block.baseLine >= 0) {
      const api = ompBlockApi(block);
      if (!isHeadroomCompatibleApi(api)) return false;
      const original =
        block.marker ||
        (!pointsToProxy(block.baseUrl, port) ? block.baseUrl : ompProviderUpstream(provider, port)?.url);
      if (!original) return false;
      return routeOmpGateway({ provider, baseUrl: original, model: slash > 0 ? model : null }, port);
    }
    return true;
  }

  const endpoint = (slash > 0 ? ompCachedEndpoint(model) : null) ?? ompCachedProviderEndpoint(provider);
  if (!endpoint || !isHeadroomCompatibleApi(endpoint.api)) return false;

  const baseUrl = `http://127.0.0.1:${port}${proxyApiPath(endpoint.api)}`;
  const blockLines = [`  ${endpoint.provider}:`];
  // A mixed-dialect provider must keep model-level API selection from its catalog.
  // OMP 19.3 removed Gemini CLI, but older versions resolve its API from the built-in catalog.
  if (endpoint.api !== 'google-gemini-cli' && !ompProviderIsMultiDialect(endpoint.provider))
    blockLines.push(`    api: ${endpoint.api}`);
  blockLines.push(`    # tersio-headroom-upstream: ${endpoint.baseUrl}`, `    baseUrl: ${baseUrl}`);
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((line) => /^providers:\s*$/.test(line));
  if (at < 0) return false;
  lines.splice(at + 1, 0, ...blockLines);
  try {
    fs.writeFileSync(file, lines.join('\n'), 'utf8');
    return true;
  } catch {
    return false;
  }
}
