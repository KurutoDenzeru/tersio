// The endpoints Tersio writes itself, for every agent it can route. Only the active provider's
// endpoint changes, so a later model edit stays intact and the off switch puts the old URL back.

import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { TokenfoldUpstreams, UpstreamDialect } from './tokenfold-proxy.ts';
import {
  TOKENFOLD_PUBLIC_UPSTREAM,
  tokenfoldProxyPort,
  tokenfoldProxyUpstream,
  tokenfoldProxyUrl,
  liveUpstream,
  ompModelsFile,
  ompConfigFile,
  ompRoutedModelsFiles,
  opencodeConfigFiles,
  sameUpstream,
  upstreamEntries,
  upstreamMismatches,
} from './tokenfold-proxy.ts';
import { liveTokenfoldUpstreams, saveDeploymentUpstreams } from './tokenfold-runtime.ts';
import { activePiModel } from './live-model.ts';
import { agentProviderRoute, ensureAgentProviderRoute } from './tokenfold-agent.ts';
import { codexConfigFile } from './codex-state.ts';
import { claudeHome } from './claude-state.ts';
import type { TokenfoldRoute } from './tokenfold-routing.ts';
import {
  describeTokenfoldRoute,
  dshDefaultRoute,
  dshProfileFiles,
  dshProviders,
  jsonBaseUrl,
  jsonModelEntry,
  liveModelFor,
  readTokenfoldRoute,
  sameProxyEndpoint,
  stripJsonComments,
} from './tokenfold-routing.ts';
import { splicePath } from './jsonc-edit.ts';
import { HOST_CAPS } from './host-caps.ts';
import { readLitellmCompression } from './plugin-settings.ts';
import type { TokenfoldRouteRecord } from './state.ts';
import { patchState, readState } from './state.ts';
import { homeDir, piAgentDir, pigAgentDir, tersioHome, writeTextAtomic } from './utils.ts';

export type NativeRouteHost = 'pi' | 'pig' | 'dsh' | 'opencode' | 'omp';
export const NATIVE_ROUTE_HOSTS: ReadonlyArray<NativeRouteHost> = ['pi', 'pig', 'dsh', 'opencode', 'omp'];

export interface NativeRouteResult {
  ok: boolean;
  detail: string;
}

const CODEX_TOKENFOLD_BACKUP = 'tokenfold-codex.json';
// Codex refuses a user block with this ID; the built-in provider is routed through `openai_base_url`.
const CODEX_RESERVED_PROVIDERS = new Set(['openai']);

export interface CodexRootBackup {
  modelProvider: string | null;
  modelProviderPresent: boolean;
  openaiBaseUrl: string | null;
  openaiBaseUrlPresent: boolean;
  provider?: string | null;
  providerBaseUrl?: string | null;
  providerBaseUrlPresent?: boolean;
}

function codexConfigText(): string | null {
  try {
    return readFileSync(codexConfigFile(), 'utf8');
  } catch {
    return null;
  }
}

/** The two root keys Tokenfold's Codex init replaces; absence is distinct from an empty value. */
function codexRootValue(text: string, key: string): { value: string | null; present: boolean } {
  let present = false;
  let value: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break;
    const match = line.match(new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`));
    if (!match) continue;
    present = true;
    value = match[1]!
      .replace(/\s+#.*$/, '')
      .trim()
      .replace(/^["']|["']$/g, '');
  }
  return { value, present };
}

function codexSectionValue(text: string, section: string, key: string): { value: string | null; present: boolean } {
  let active = false;
  let present = false;
  let value: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) {
      if (active) break;
      active = trimmed === `[${section}]`;
      continue;
    }
    if (!active) continue;
    const match = trimmed.match(new RegExp(`^${key}\\s*=\\s*(.*)$`));
    if (!match) continue;
    present = true;
    value = match[1]!
      .replace(/\s+#.*$/, '')
      .trim()
      .replace(/^["']|["']$/g, '');
  }
  return { value, present };
}

function readCodexBackup(): CodexRootBackup | null {
  try {
    const parsed = JSON.parse(
      readFileSync(path.join(tersioHome(), CODEX_TOKENFOLD_BACKUP), 'utf8'),
    ) as Partial<CodexRootBackup>;
    return {
      modelProvider: typeof parsed.modelProvider === 'string' ? parsed.modelProvider : null,
      modelProviderPresent: parsed.modelProviderPresent === true,
      openaiBaseUrl: typeof parsed.openaiBaseUrl === 'string' ? parsed.openaiBaseUrl : null,
      openaiBaseUrlPresent: parsed.openaiBaseUrlPresent === true,
      provider: typeof parsed.provider === 'string' ? parsed.provider : null,
      providerBaseUrl: typeof parsed.providerBaseUrl === 'string' ? parsed.providerBaseUrl : null,
      providerBaseUrlPresent: parsed.providerBaseUrlPresent === true,
    };
  } catch {
    return null;
  }
}

function writeCodexBackup(backup: CodexRootBackup): boolean {
  try {
    const root = tersioHome();
    writeTextAtomic(path.join(root, CODEX_TOKENFOLD_BACKUP), `${JSON.stringify(backup, null, 2)}\n`);
    return true;
  } catch {
    return false;
  }
}

function removeCodexBackup(): void {
  try {
    const file = path.join(tersioHome(), CODEX_TOKENFOLD_BACKUP);
    if (existsSync(file)) {
      // This file is Tersio's own marker, not a host config.
      rmSync(file, { force: true });
    }
  } catch {
    /* a missing marker is already clean */
  }
}

/** Put the root provider keys back after Tokenfold's own unwrap removes its block. */
export function restoreCodexRoot(text: string, backup: CodexRootBackup): string {
  const lines = text.split(/\r?\n/);
  const firstSection = lines.findIndex((line) => /^\s*\[/.test(line));
  const end = firstSection < 0 ? lines.length : firstSection;
  const root = lines.slice(0, end).filter((line) => !/^\s*(model_provider|openai_base_url)\s*=/.test(line));
  const restored: string[] = [];
  if (backup.modelProviderPresent && backup.modelProvider !== null)
    restored.push(`model_provider = ${JSON.stringify(backup.modelProvider)}`);
  if (backup.openaiBaseUrlPresent && backup.openaiBaseUrl !== null)
    restored.push(`openai_base_url = ${JSON.stringify(backup.openaiBaseUrl)}`);
  return [...root, ...restored, ...lines.slice(end)].join(text.includes('\r\n') ? '\r\n' : '\n');
}

export function setTomlSectionValue(text: string, section: string, key: string, value: string): string {
  const lines = text.split(/\r?\n/);
  const header = `[${section}]`;
  const start = lines.findIndex((line) => line.trim() === header);
  const rendered = `${key} = ${JSON.stringify(value)}`;
  if (start < 0) return [...lines, '', header, rendered].join(text.includes('\r\n') ? '\r\n' : '\n');
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*\[/.test(lines[i]!)) {
      end = i;
      break;
    }
  }
  const at = lines.findIndex((line, i) => i > start && i < end && new RegExp(`^\\s*${key}\\s*=`).test(line));
  if (at >= 0) lines[at] = rendered;
  else lines.splice(end, 0, rendered);
  return lines.join(text.includes('\r\n') ? '\r\n' : '\n');
}

/** Drop a section a writer created; Codex treats `model_providers.openai` as an invalid override. */
export function removeTomlSection(text: string, section: string): string {
  const lines = text.split(/\r?\n/);
  const header = `[${section}]`;
  const start = lines.findIndex((line) => line.trim() === header);
  if (start < 0) return text;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*\[/.test(lines[i]!)) {
      end = i;
      break;
    }
  }
  lines.splice(start, end - start);
  return lines.join(text.includes('\r\n') ? '\r\n' : '\n');
}

function routableCodexProvider(value: string | null | undefined): string | null {
  if (!value || value === 'tokenfold' || CODEX_RESERVED_PROVIDERS.has(value)) return null;
  return value;
}

export function inferCodexRootBackup(text: string, proxyUrl: string = tokenfoldProxyUrl()): CodexRootBackup {
  const upstream = tokenfoldProxyUpstream('openai', undefined, tokenfoldProxyPort(proxyUrl));
  const modelProvider = codexRootValue(text, 'model_provider');
  // An absent provider is Codex's built-in OpenAI route, which only `openai_base_url` can move.
  const provider = routableCodexProvider(modelProvider.value);
  const providerBase = provider
    ? codexSectionValue(text, `model_providers.${provider}`, 'base_url')
    : { value: null, present: false };
  if (modelProvider.value === 'tokenfold') {
    return {
      modelProvider: null,
      modelProviderPresent: false,
      openaiBaseUrl: upstream && upstream !== tokenfoldProxyUrl() ? upstream : null,
      openaiBaseUrlPresent: Boolean(upstream && upstream !== tokenfoldProxyUrl()),
      provider: null,
      providerBaseUrl: null,
      providerBaseUrlPresent: false,
    };
  }
  const base = codexRootValue(text, 'openai_base_url');
  return {
    modelProvider: modelProvider.value,
    modelProviderPresent: modelProvider.present,
    openaiBaseUrl: base.value,
    openaiBaseUrlPresent: base.present,
    provider,
    providerBaseUrl: providerBase.value,
    providerBaseUrlPresent: providerBase.present,
  };
}

/** Undo our route in `text`: only values still on the proxy are ours, anything else is a newer edit. */
function undoCodexRoute(text: string, held: CodexRootBackup, proxyUrl: string): string {
  const provider = codexRootValue(text, 'model_provider');
  const base = codexRootValue(text, 'openai_base_url');
  const ours = provider.value === 'tokenfold';
  const root = { ...held };
  if (!ours && provider.value !== held.modelProvider) {
    root.modelProvider = provider.value;
    root.modelProviderPresent = provider.present;
  }
  if (!ours && (base.value === null || !sameProxyEndpoint(base.value, proxyUrl))) {
    root.openaiBaseUrl = base.value;
    root.openaiBaseUrlPresent = base.present;
  }
  return restoreCodexProvider(restoreCodexRoot(text, root), held, proxyUrl);
}

function restoreCodexProvider(text: string, held: CodexRootBackup, proxyUrl: string): string {
  if (!held.provider || !held.providerBaseUrl) return text;
  const section = `model_providers.${held.provider}`;
  const now = codexSectionValue(text, section, 'base_url').value;
  return now && sameProxyEndpoint(now, proxyUrl)
    ? setTomlSectionValue(text, section, 'base_url', held.providerBaseUrl)
    : text;
}

/** The user's own Codex settings: the backup, corrected by edits made since. */
function codexOriginal(proxyUrl: string = tokenfoldProxyUrl()): CodexRootBackup | null {
  const held = readCodexBackup();
  const text = codexConfigText();
  return held && text !== null ? inferCodexRootBackup(undoCodexRoute(text, held, proxyUrl), proxyUrl) : held;
}


/** Point Codex's active provider at the proxy. Tersio writes the TOML itself and records the original. */
export async function routeCodexTokenfold(proxyUrl: string = tokenfoldProxyUrl()): Promise<NativeRouteResult> {
  const before = codexConfigText();
  if (before !== null) {
    const held = readCodexBackup?.() ?? null;
    const clean = held ? undoCodexRoute(before, held, proxyUrl) : before;
    const original = inferCodexRootBackup(clean, proxyUrl);
    if (!held || JSON.stringify(original) !== JSON.stringify(held)) {
      if (clean !== before) writeTextAtomic(codexConfigFile(), clean);
      if (!writeCodexBackup(original)) return { ok: false, detail: 'codex: the backup could not be saved; not routed' };
    }
  }
  const after = codexConfigText() ?? '';
  const backup = readCodexBackup();
  const openaiBase = nativeProxyUrl('openai', proxyUrl);
  const provider = backup?.provider ?? 'openai';
  const routed = provider === 'openai'
    ? restoreCodexRoot(after, {
        ...(backup ?? { modelProvider: null, modelProviderPresent: false, openaiBaseUrl: null, openaiBaseUrlPresent: false }),
        openaiBaseUrl: openaiBase,
        openaiBaseUrlPresent: true,
      })
    : setTomlSectionValue(after, 'model_providers.' + provider, 'base_url', openaiBase);
  writeTextAtomic(codexConfigFile(), routed);
  const route = readTokenfoldRoute('codex', proxyUrl);
  return { ok: route.routed, detail: 'codex: ' + describeTokenfoldRoute(route) };
}

export async function unwrapCodexTokenfold(): Promise<NativeRouteResult> {
  const text = codexConfigText();
  const held = readCodexBackup();
  if (text === null || held === null) return { ok: true, detail: 'codex: no Tokenfold route recorded' };
  let restored = restoreCodexRoot(text, held);
  restored = restoreCodexProvider(restored, held, tokenfoldProxyUrl());
  writeTextAtomic(codexConfigFile(), restored);
  removeCodexBackup();
  return { ok: true, detail: 'codex: endpoint restored' };
}

function claudeFileBaseUrl(): string {
  const env = readJson(path.join(claudeHome(), 'settings.json'))?.env as Record<string, unknown> | undefined;
  return typeof env?.ANTHROPIC_BASE_URL === 'string' ? env.ANTHROPIC_BASE_URL : '';
}

/** Point Claude Code at the proxy by writing ANTHROPIC_BASE_URL and recording the original. */
export async function routeClaudeTokenfold(proxyUrl: string = tokenfoldProxyUrl()): Promise<NativeRouteResult> {
  const file = path.join(claudeHome(), 'settings.json');
  const data = existsSync(file) ? readJson(file) : {};
  if (!data) return { ok: false, detail: 'claude: settings.json is not valid JSON' };
  const before = readTokenfoldRoute('claude', proxyUrl);
  const held = nativeRouteRecords('claude');
  if (!before.routed) {
    const record: TokenfoldRouteRecord = {
      file,
      provider: 'anthropic',
      original: before.baseUrl ?? '',
      written: nativeProxyUrl('anthropic', proxyUrl),
      ...(claudeFileBaseUrl() ? { key: 'env.ANTHROPIC_BASE_URL' } : {}),
    };
    if (!saveRecords('claude', [record]))
      return { ok: false, detail: 'claude: the route record could not be saved; nothing was changed' };
  }
  data.env = { ...(data.env as Record<string, unknown> | undefined), ANTHROPIC_BASE_URL: nativeProxyUrl('anthropic', proxyUrl) };
  try {
    writeTextAtomic(file, JSON.stringify(data, null, 2) + '\n');
  } catch (e) {
    saveRecords('claude', held);
    return { ok: false, detail: 'claude: ANTHROPIC_BASE_URL could not be written: ' + (e as Error).message };
  }
  const route = readTokenfoldRoute('claude', proxyUrl);
  return { ok: route.routed, detail: 'claude: ' + describeTokenfoldRoute(route) };
}

export async function unwrapClaudeTokenfold(): Promise<NativeRouteResult> {
  const current = claudeFileBaseUrl();
  const record = nativeRouteRecords('claude')[0];
  const keep = current && !sameProxyEndpoint(current, tokenfoldProxyUrl()) ? current : record?.key ? record.original : '';
  try {
    const file = path.join(claudeHome(), 'settings.json');
    const data = existsSync(file) ? readJson(file) : {};
    if (!data) throw new Error('settings.json is not valid JSON');
    const env = { ...(data.env as Record<string, unknown> | undefined) };
    if (keep) env.ANTHROPIC_BASE_URL = keep;
    else delete env.ANTHROPIC_BASE_URL;
    data.env = env;
    writeTextAtomic(file, JSON.stringify(data, null, 2) + '\n');
  } catch (e) {
    return { ok: false, detail: 'claude: ANTHROPIC_BASE_URL could not be restored: ' + (e as Error).message };
  }
  saveRecords('claude', []);
  return { ok: true, detail: 'claude: endpoint restored' };
}
export function isNativeRouteHost(host: string): host is NativeRouteHost {
  return (NATIVE_ROUTE_HOSTS as ReadonlyArray<string>).includes(host);
}

/** The URL the host's protocol needs: Anthropic and Gemini Antigravity clients use the root, OpenAI /v1. */
export function nativeProxyUrl(api: string, proxyUrl: string = tokenfoldProxyUrl()): string {
  const root = proxyUrl.replace(/\/+$/, '');
  return /anthropic|google-gemini-cli/i.test(api) ? root : `${root}/v1`;
}

/** Claude is routed by Tokenfold's writer, but Tersio records the URL it replaced. */
type RecordedHost = NativeRouteHost | 'claude';

export function nativeRouteRecords(host: RecordedHost): TokenfoldRouteRecord[] {
  return readState().tokenfoldRoutes?.[host] ?? [];
}

export function hasNativeRoute(host: NativeRouteHost): boolean {
  return nativeRouteRecords(host).length > 0;
}

/**
 * True when a tool other than Tersio put the endpoint back. A model switcher that owns the provider
 * block rewrites it on every switch, so the recorded route disappears without the user asking.
 * Only the endpoint Tersio replaced counts: a newer edit of the user's own is left alone.
 */
export function routeDrifted(host: string, route: TokenfoldRoute): boolean {
  if (!isNativeRouteHost(host) || !route.measured || route.routed || !route.baseUrl) return false;
  const current = route.baseUrl;
  return nativeRouteRecords(host).some((record) => sameProxyEndpoint(current, record.original));
}

function saveRecords(host: RecordedHost, records: TokenfoldRouteRecord[]): boolean {
  const before = readState().tokenfoldRoutes;
  const all = { ...before };
  if (records.length > 0) all[host] = records;
  else delete all[host];
  if (patchState({ tokenfoldRoutes: all })) return true;
  // A write that did not reach the store may still sit in the process-local copy, where a later route-off would
  // read it as Tersio's own: put this host's previous value back. Only this host: another process may have saved
  // another host's route since `before` was read, and the whole row from that snapshot would erase it.
  const back = { ...readState().tokenfoldRoutes };
  const previous = before?.[host];
  if (previous) back[host] = previous;
  else delete back[host];
  patchState({ tokenfoldRoutes: back });
  return false;
}

interface Target {
  file: string;
  provider: string;
  /** Set when the record owns one model's endpoint instead of the provider's. */
  model?: string;
  api: string;
  original: string;
  write: (url: string) => void;
  /** The dotted key inside the provider block, when the endpoint is nested. */
  key?: string;
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The endpoint key a block actually uses, so a write keeps the host's own spelling. */
function endpointKey(record: Record<string, unknown>): string {
  return ['baseUrl', 'baseURL', 'base_url'].find((key) => typeof record[key] === 'string') ?? '';
}

/** The protocol, host, and port two endpoints share; a path may differ and still reach one service. */
function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

/** Write one endpoint into the provider block, or into the model entry that overrides it. */
function writeJsonEndpoint(file: string, provider: string, model: string | null, key: string, url: string): void {
  const fresh = readJson(file);
  if (!fresh) throw new Error(`${file} is not valid JSON`);
  const list =
    fresh.providers && typeof fresh.providers === 'object' ? (fresh.providers as Record<string, unknown>) : {};
  const block = list[provider];
  if (!block || typeof block !== 'object') throw new Error(`${provider} is not in ${file}`);
  const target = model
    ? jsonModelEntry(block as Record<string, unknown>, model, provider)
    : (block as Record<string, unknown>);
  if (!target) throw new Error(`${model} is not in ${file}`);
  target[key] = url;
  writeTextAtomic(file, `${JSON.stringify(fresh, null, 2)}\n`);
}

function piTargets(host: 'pi' | 'pig'): Target[] {
  const dir = host === 'pig' ? pigAgentDir() : piAgentDir();
  const settings = readJson(path.join(dir, 'settings.json'));
  const modelsFile = path.join(dir, 'models.json');
  const models = readJson(modelsFile);
  if (!settings || !models) return [];
  const { provider } = activePiModel(settings, host);
  if (!provider) return [];
  const providers =
    models.providers && typeof models.providers === 'object' ? (models.providers as Record<string, unknown>) : {};
  const entry = providers[provider];
  const record = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : null;
  if (!record) return [];
  const api = typeof record.api === 'string' ? record.api : '';
  const targets: Target[] = [];
  const providerKey = endpointKey(record);
  if (providerKey) {
    targets.push({
      file: modelsFile,
      provider,
      api,
      original: record[providerKey] as string,
      write: (url: string) => writeJsonEndpoint(modelsFile, provider, null, providerKey, url),
    });
  }
  // Every model that names its own endpoint beats the provider's, so each is routed beside it.
  for (const item of Array.isArray(record.models) ? record.models : []) {
    if (!item || typeof item !== 'object') continue;
    const modelEntry = item as Record<string, unknown>;
    const id = typeof modelEntry.id === 'string' ? modelEntry.id : '';
    const key = endpointKey(modelEntry);
    if (!id || !key) continue;
    targets.push({
      file: modelsFile,
      provider,
      model: id,
      api: typeof modelEntry.api === 'string' ? modelEntry.api : api,
      original: modelEntry[key] as string,
      write: (url: string) => writeJsonEndpoint(modelsFile, provider, id, key, url),
    });
  }
  return targets;
}

/** The dsh files that hold the active provider, with the settings file first. */
function dshTargets(): Target[] {
  const root = path.join(homeDir(), '.dsh');
  const settingsFile = path.join(root, 'settings.yaml');
  const profiles = dshProfileFiles(root);
  const profile = profiles[0];
  if (!profile) return [];
  let provider = '';
  try {
    provider = dshDefaultRoute(readFileSync(profile, 'utf8')).provider;
  } catch {
    /* absent */
  }
  if (!provider) return [];
  const targets: Target[] = [];
  // The active profile only: writing the other one would route an app that is not running.
  for (const file of [settingsFile, profile]) {
    if (!existsSync(file)) continue;
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const block = dshProviders(text).find((entry) => entry.name === provider && entry.baseLine >= 0);
    if (!block || !block.baseUrl) continue;
    targets.push({
      file,
      provider,
      api: block.api,
      original: block.baseUrl,
      write: (url: string) => {
        const fresh = readFileSync(file, 'utf8');
        const freshBlock = dshProviders(fresh).find((entry) => entry.name === provider && entry.baseLine >= 0);
        if (!freshBlock) throw new Error(`${provider} is not in ${file}`);
        const lines = fresh.split(/\r?\n/);
        const line = lines[freshBlock.baseLine];
        if (line === undefined) throw new Error(`${file} changed while routing`);
        const indent = line.match(/^\s*/)?.[0] ?? '';
        const comment = line.match(/\s+#.*$/)?.[0] ?? '';
        lines[freshBlock.baseLine] = `${indent}baseURL: ${url}${comment}`;
        writeTextAtomic(file, lines.join(fresh.includes('\r\n') ? '\r\n' : '\n'));
      },
    });
  }
  return targets;
}

/** Where OpenCode keeps the active provider's endpoint: V2 `providers.<id>.settings`, V1 `provider.<id>`. */
function opencodeEndpoint(data: Record<string, unknown>, provider: string): { key: string; original: string } | null {
  const map =
    data.providers && typeof data.providers === 'object'
      ? 'providers'
      : data.provider && typeof data.provider === 'object'
        ? 'provider'
        : '';
  if (!map) return null;
  const providers = data[map] as Record<string, unknown>;
  const block = providers[provider];
  if (!block || typeof block !== 'object') return null;
  const record = block as Record<string, unknown>;
  const settings =
    record.settings && typeof record.settings === 'object' ? (record.settings as Record<string, unknown>) : {};
  const options =
    record.options && typeof record.options === 'object' ? (record.options as Record<string, unknown>) : {};
  // V2 first: `settings.baseURL`. Then V1's `api`, then the spellings an older config may carry.
  const candidates: Array<[string, unknown]> =
    map === 'providers'
      ? [['settings.baseURL', settings.baseURL]]
      : [
          ['options.baseURL', options.baseURL],
          ['options.baseUrl', options.baseUrl],
          ['options.base_url', options.base_url],
          ['baseURL', record.baseURL],
          ['baseUrl', record.baseUrl],
          ['base_url', record.base_url],
          ['api', record.api],
        ];
  for (const [key, value] of candidates) {
    if (typeof value === 'string' && value.trim() !== '') return { key: `${map}.${provider}.${key}`, original: value };
  }
  return null;
}

function readDotted(record: Record<string, unknown>, key: string): unknown {
  return key
    .split('.')
    .reduce<unknown>(
      (value, part) => (value && typeof value === 'object' ? (value as Record<string, unknown>)[part] : undefined),
      record,
    );
}

function writeDotted(record: Record<string, unknown>, key: string, value: string): void {
  const parts = key.split('.');
  let cursor: Record<string, unknown> = record;
  for (const part of parts.slice(0, -1)) {
    const next = cursor[part];
    if (!next || typeof next !== 'object') throw new Error(`${part} is not an object`);
    cursor = next as Record<string, unknown>;
  }
  cursor[parts[parts.length - 1]!] = value;
}

/** Write one OpenCode endpoint. A `.jsonc` file is edited in place, so its comments survive. */
function writeOpencodeEndpoint(file: string, key: string, url: string): void {
  if (file.toLowerCase().endsWith('.jsonc')) {
    const next = splicePath(readFileSync(file, 'utf8'), key.split('.'), url);
    if (next === null)
      throw new Error(`${key} is not in ${file}; add it by hand or run tersio install --host opencode`);
    writeTextAtomic(file, next);
    return;
  }
  const data = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  writeDotted(data, key, url);
  writeTextAtomic(file, `${JSON.stringify(data, null, 2)}\n`);
}
function opencodeApi(data: Record<string, unknown>, provider: string): string {
  const map = data.providers ?? data.provider;
  const entry = map && typeof map === 'object' ? (map as Record<string, unknown>)[provider] : null;
  if (!entry || typeof entry !== 'object') return 'openai-completions';
  const record = entry as Record<string, unknown>;
  const identity = [record.package, record.npm, record.canonical, record.api, provider]
    .filter((value): value is string => typeof value === 'string')
    .join(' ');
  if (/anthropic/i.test(identity)) return 'anthropic-messages';
  return 'openai-completions';
}

/**
 * OpenCode's active provider: V2 keeps the endpoint under `providers.<id>.settings`, V1 under its own
 * options. A config with no endpoint to move is skipped rather than flattened to invent one.
 */
function opencodeTargets(): Target[] {
  for (const file of opencodeConfigFiles()) {
    if (!existsSync(file)) continue;
    let text: string;
    let data: Record<string, unknown>;
    try {
      text = readFileSync(file, 'utf8');
      data = JSON.parse(stripJsonComments(text)) as Record<string, unknown>;
    } catch {
      return [];
    }
    const model = typeof data.model === 'string' ? data.model : '';
    if (!model.includes('/')) return [];
    const provider = model.slice(0, model.indexOf('/'));
    const endpoint = opencodeEndpoint(data, provider);
    if (!endpoint) return [];
    const api = opencodeApi(data, provider);
    return [
      {
        file,
        provider,
        key: endpoint.key,
        api,
        original: endpoint.original,
        write: (url: string) => writeOpencodeEndpoint(file, endpoint.key, url),
      },
    ];
  }
  return [];
}

/** omp's default provider, read from config.yml's modelRoles.default. */
function ompDefaultProvider(): string {
  try {
    const lines = readFileSync(ompConfigFile(), 'utf8').split(/\r?\n/);
    let inRoles = false;
    for (const line of lines) {
      if (/^modelRoles:\s*$/.test(line)) {
        inRoles = true;
        continue;
      }
      if (!inRoles) continue;
      if (!/^\s/.test(line)) break;
      const m = line.match(/^\s+default:\s*([^\s#]+)/);
      if (!m) continue;
      const bare = m[1]!.replace(/:[^:]+$/, '');
      const slash = bare.indexOf('/');
      return slash > 0 ? bare.slice(0, slash) : '';
    }
    return '';
  } catch {
    return '';
  }
}

/** The provider omp calls: its pinned default role, or the model the running session reported. */
function ompActiveProvider(): string {
  return ompDefaultProvider() || liveModelFor('omp')?.provider || '';
}

/** One `baseUrl:` line in models.yml, written in place. */
function yamlBaseUrlTarget(file: string, provider: string, api: string, line: number, original: string): Target {
  return {
    file,
    provider,
    api,
    original,
    write: (url: string) => {
      const fresh = readFileSync(file, 'utf8');
      const freshLines = fresh.split(/\r?\n/);
      const indent = freshLines[line]?.match(/^\s*/)?.[0] ?? '    ';
      freshLines[line] = indent + 'baseUrl: ' + url;
      writeTextAtomic(file, freshLines.join(fresh.includes('\r\n') ? '\r\n' : '\n'));
    },
  };
}

interface YamlEndpointLine {
  line: number;
  value: string;
  api: string;
}

function yamlValue(trimmed: string): string {
  return trimmed.slice(trimmed.indexOf(':') + 1).trim().replace(/^['"]|['"]$/g, '');
}

interface YamlModelEndpoint extends YamlEndpointLine {
  id: string;
}

/** The `baseUrl:` lines of one provider block: its own, and every model entry that overrides it. */
function ompEndpointLines(
  text: string,
  provider: string,
): { provider: YamlEndpointLine | null; models: YamlModelEndpoint[] } {
  const lines = text.split(/\r?\n/);
  let inProvider = false;
  let inModels = false;
  let providerApi = '';
  let providerHit: YamlEndpointLine | null = null;
  const models: YamlModelEndpoint[] = [];
  let entryId = '';
  let entryApi = '';
  let entryBase: { line: number; value: string } | null = null;
  const finish = (): void => {
    if (entryId && entryBase)
      models.push({ ...entryBase, api: entryApi || providerApi || 'openai-completions', id: entryId });
    entryId = '';
    entryApi = '';
    entryBase = null;
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;
    if (indent === 2 && /^[^:\s][^:]*:\s*$/.test(trimmed)) {
      finish();
      inProvider = trimmed.slice(0, -1) === provider;
      inModels = false;
      providerApi = '';
      continue;
    }
    if (!inProvider) continue;
    if (indent === 4 && trimmed === 'models:') {
      inModels = true;
      continue;
    }
    if (indent === 4 && trimmed.startsWith('api:')) {
      providerApi = yamlValue(trimmed);
      continue;
    }
    if (indent === 4 && trimmed.startsWith('baseUrl:')) {
      providerHit = { line: i, value: yamlValue(trimmed), api: providerApi || 'openai-completions' };
      continue;
    }
    if (!inModels) continue;
    if (trimmed.startsWith('- ')) {
      finish();
      const rest = trimmed.slice(2).trim();
      if (rest.startsWith('api:')) entryApi = yamlValue(rest);
      continue;
    }
    if (indent < 6) continue;
    if (trimmed.startsWith('id:')) entryId = yamlValue(trimmed);
    else if (trimmed.startsWith('api:')) entryApi = yamlValue(trimmed);
    else if (trimmed.startsWith('baseUrl:')) entryBase = { line: i, value: yamlValue(trimmed) };
  }
  finish();
  return { provider: providerHit, models };
}

/** One `baseUrl:` line of a provider block, or of the model entry that overrides it. */
function ompEndpointLine(text: string, provider: string, model: string | null): YamlEndpointLine | null {
  const found = ompEndpointLines(text, provider);
  if (!model) return found.provider;
  return found.models.find((entry) => entry.id === model) ?? null;
}

function ompTargets(): Target[] {
  const provider = ompActiveProvider();
  if (!provider) return [];
  const file = ompModelsFile();
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const found = ompEndpointLines(text, provider);
  const targets: Target[] = [];
  if (found.provider)
    targets.push(yamlBaseUrlTarget(file, provider, found.provider.api, found.provider.line, found.provider.value));
  // Every model entry that names its own endpoint beats the provider's, so each is routed beside it.
  for (const entry of found.models) {
    const target = yamlBaseUrlTarget(file, provider, entry.api, entry.line, entry.value);
    target.model = entry.id;
    targets.push(target);
  }
  return targets;
}

const TARGET_PLANNERS: Record<NativeRouteHost, () => Target[]> = {
  pi: () => piTargets('pi'),
  pig: () => piTargets('pig'),
  dsh: dshTargets,
  opencode: opencodeTargets,
  omp: ompTargets,
};

/** Point the active provider at Tokenfold and keep the URL it replaced. */
export function installNativeRoute(host: NativeRouteHost, proxyUrl: string = tokenfoldProxyUrl()): NativeRouteResult {
  // A provider change leaves the old record behind; put that endpoint back before recording a new one.
  if (nativeRouteRecords(host).length > 0) {
    const restored = removeNativeRoute(host);
    if (!restored.ok) return restored;
  }
  let targets: Target[];
  try {
    targets = TARGET_PLANNERS[host]();
  } catch (e) {
    return { ok: false, detail: (e as Error).message };
  }
  if (targets.length === 0) return { ok: false, detail: `no active provider endpoint found for ${host}` };
  // The LiteLLM guardrail (or nobody) owns litellm models under gateway/off, so the durable local
  // proxy must not become a second owner by routing that provider here.
  const litellmPolicy = readLitellmCompression(host);
  if (litellmPolicy !== 'local') {
    targets = targets.filter((target) => target.provider !== 'litellm');
    if (targets.length === 0) {
      return {
        ok: true,
        detail: `${host}: litellm models follow the ${litellmPolicy} policy; no local route written`,
      };
    }
  }
  // A model's own endpoint may spell its path differently, so only the service has to match.
  for (const target of targets) {
    if (!target.model) continue;
    const provider = targets.find(
      (entry) => !entry.model && entry.file === target.file && entry.provider === target.provider,
    );
    const expected = provider ? provider.original : target.original;
    // A leftover proxy URL from an interrupted restore is ours: the provider's endpoint is the original.
    if (sameProxyEndpoint(target.original, proxyUrl)) {
      target.original = /anthropic/i.test(target.api) ? originOf(expected) : expected;
      continue;
    }
    if (!sameOrigin(target.original, expected)) {
      return {
        ok: false,
        detail: `${host}: ${target.original} is a different service from ${expected}. Route ${target.model} by hand.`,
      };
    }
  }
  // A route only makes sense when the proxy names the provider it replaces for this protocol.
  const live = new Map<UpstreamDialect, TokenfoldUpstreams | null>();
  for (const target of targets) {
    const dialect = dialectOf(target.api);
    const anthropic = dialect === 'anthropic';
    // A host with no endpoint of its own still has a public default the proxy must name.
    const expected = target.original || (anthropic ? 'https://api.anthropic.com' : '');
    // A running proxy is what the route will actually reach, so its flags win; the saved deployment
    // answers only when none can be read. An absent flag means tokenfold's public default.
    const port = tokenfoldProxyPort(proxyUrl);
    if (!live.has(dialect)) live.set(dialect, liveTokenfoldUpstreams(port, [dialect]));
    const running = live.get(dialect) ?? null;
    const upstream = running ? liveUpstream(running, dialect) : tokenfoldProxyUpstream(target.api, undefined, port);
    if (!upstream) {
      const flag = anthropic ? '--anthropic-api-url' : '--openai-api-url';
      return {
        ok: false,
        detail: `${host}: Tokenfold names no upstream for ${target.api || 'OpenAI'} traffic. Start it with ${flag} ${expected} first.`,
      };
    }
    const matches = target.model ? sameOrigin(upstream, expected) : sameUpstream(upstream, expected);
    if (expected && !matches) {
      // One proxy forwards to one upstream; moving it for this agent would strand the others.
      const others = tokenfoldRoutedHosts(host);
      const already =
        others.length > 0
          ? ` Already routed through ${upstream}: ${others.join(', ')}; repointing the proxy would break ${others.length === 1 ? 'it' : 'them'}.`
          : '';
      return {
        ok: false,
        detail: `${host}: ${expected} is not Tokenfold's upstream (${upstream}).${already} Start Tokenfold with ${expected} first.`,
      };
    }
  }
  const planned = targets
    .map((target) => ({ target, url: nativeProxyUrl(target.api, proxyUrl) }))
    .filter(({ target, url }) => !sameProxyEndpoint(target.original, url));
  if (planned.length === 0) return { ok: true, detail: `${host} already reaches Tokenfold` };
  const records: TokenfoldRouteRecord[] = planned.map(({ target, url }) => ({
    file: target.file,
    provider: target.provider,
    model: target.model,
    original: target.original,
    written: url,
    ...(target.key ? { key: target.key } : {}),
  }));
  // The undo record lands before the first write: an endpoint Tersio cannot put back is never moved.
  if (!saveRecords(host, records)) {
    return { ok: false, detail: `${host}: the route record could not be saved; no endpoint was changed` };
  }
  let written = 0;
  try {
    for (const { target, url } of planned) {
      target.write(url);
      written += 1;
    }
  } catch (e) {
    // The endpoint whose write threw is included: a failed write may have changed it halfway. Only an endpoint
    // that could not be put back keeps its record.
    const stranded: TokenfoldRouteRecord[] = [];
    for (let index = 0; index <= written; index += 1) {
      const { target } = planned[index]!;
      try {
        target.write(target.original);
      } catch {
        stranded.push(records[index]!);
      }
    }
    saveRecords(host, stranded);
    return { ok: false, detail: (e as Error).message };
  }
  const check = readTokenfoldRoute(host, proxyUrl);
  if (check.routed) {
    return {
      ok: true,
      detail: `${host}: ${records.length} endpoint${records.length === 1 ? '' : 's'} routed through Tokenfold`,
    };
  }
  const restored = removeNativeRoute(host);
  return {
    ok: false,
    detail: `${host} still bypasses Tokenfold after the write (${describeTokenfoldRoute(check)})${restored.ok ? ', endpoints restored' : ''}`,
  };
}

/** The agents routed at the proxy right now; without one, nothing needs a proxy at all. */
export function tokenfoldRoutedHosts(except?: string): string[] {
  const routed = Object.keys(HOST_CAPS).filter((id) => id !== except && readTokenfoldRoute(id).routed);
  // Excluding OMP means the active route was removed, not that every other profile is unrouted.
  if (ompRoutedModelsFiles().length > 0 && !routed.includes('omp')) routed.push('omp');
  return routed;
}

function dialectOf(api: string): UpstreamDialect {
  return /anthropic/i.test(api) ? 'anthropic' : 'openai';
}

function forDialect(dialect: UpstreamDialect, url: string): TokenfoldUpstreams {
  return dialect === 'anthropic' ? { anthropic: url } : { openai: url };
}

/** Tokenfold sends a ChatGPT login to chatgpt.com whatever its OpenAI upstream is. Never log this file. */
function codexUsesChatgptLogin(): boolean {
  try {
    const auth = JSON.parse(readFileSync(path.join(path.dirname(codexConfigFile()), 'auth.json'), 'utf8')) as {
      OPENAI_API_KEY?: unknown;
      tokens?: { access_token?: unknown } | null;
    };
    return !auth.OPENAI_API_KEY && typeof auth.tokens?.access_token === 'string';
  } catch {
    return false;
  }
}

function codexDefault(): TokenfoldUpstreams {
  return codexUsesChatgptLogin() ? {} : { openai: TOKENFOLD_PUBLIC_UPSTREAM.openai };
}

/** What a routed host called before it was routed; null when nobody recorded it. */
function recordedUpstreams(host: string): TokenfoldUpstreams | null {
  const proxy = tokenfoldProxyUrl();
  if (isNativeRouteHost(host)) {
    const records = nativeRouteRecords(host).filter((r) => r.original && !sameProxyEndpoint(r.original, proxy));
    const record = records.find((r) => !r.model) ?? records[0];
    // nativeProxyUrl writes /v1 for OpenAI and the bare root for Anthropic.
    return record ? forDialect(/\/v1\/?$/.test(record.written) ? 'openai' : 'anthropic', record.original) : null;
  }
  if (host === 'codex') {
    const backup = codexOriginal();
    if (!backup) return null;
    const url = (backup.provider && backup.providerBaseUrl) || backup.openaiBaseUrl;
    if (!url) return codexDefault();
    return sameProxyEndpoint(url, proxy) ? null : { openai: url };
  }
  if (host === 'claude') {
    const record = nativeRouteRecords('claude')[0];
    return record ? { anthropic: record.original || TOKENFOLD_PUBLIC_UPSTREAM.anthropic } : null;
  }
  return null;
}

/** The upstreams one host needs from the shared proxy, routed or not. */
export function tokenfoldRouteUpstreams(host: string): TokenfoldUpstreams {
  const route = readTokenfoldRoute(host);
  if (route.routed) return recordedUpstreams(host) ?? {};
  if (host === 'claude') return { anthropic: route.baseUrl || TOKENFOLD_PUBLIC_UPSTREAM.anthropic };
  if (host === 'codex') return route.baseUrl ? { openai: route.baseUrl } : codexDefault();
  if (!isNativeRouteHost(host)) return {};
  const targets = TARGET_PLANNERS[host]().filter((t) => !sameProxyEndpoint(t.original, tokenfoldProxyUrl()));
  const target = targets.find((t) => !t.model) ?? targets[0];
  if (target) return forDialect(dialectOf(target.api), target.original);
  const catalog = agentProviderRoute(host)?.catalog;
  return catalog ? forDialect(dialectOf(catalog.api), catalog.baseUrl) : {};
}

export interface RoutedUpstreams {
  upstreams: TokenfoldUpstreams;
  /** Routed hosts whose original endpoint nobody recorded. */
  unknown: string[];
  /** Set when two hosts need different upstreams for one dialect; the proxy must not be started. */
  conflict: string | null;
}

/** An address safe to print: no user info, query or fragment. */
function printable(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return 'an unreadable URL';
  }
}

/** What the shared proxy must forward for every routed host, plus one about to join. Throws on an invalid OMP profile. */
export function routedTokenfoldUpstreams(joining?: string): RoutedUpstreams {
  const upstreams: TokenfoldUpstreams = {};
  const owner: Partial<Record<UpstreamDialect, string>> = {};
  const unknown: string[] = [];
  for (const host of new Set([...(joining ? [joining] : []), ...tokenfoldRoutedHosts()])) {
    const needs = readTokenfoldRoute(host).routed ? recordedUpstreams(host) : tokenfoldRouteUpstreams(host);
    if (!needs) {
      unknown.push(host);
      continue;
    }
    for (const [dialect, url] of upstreamEntries(needs)) {
      const held = upstreams[dialect];
      if (held && !sameUpstream(held, url)) {
        return {
          upstreams: {},
          unknown,
          conflict: `${owner[dialect]} needs ${dialect} traffic sent to ${printable(held)}, ${host} needs ${printable(url)}; one Tokenfold proxy serves one of them. Turn Tokenfold off for one agent.`,
        };
      }
      if (!held) {
        upstreams[dialect] = url;
        owner[dialect] = host;
      }
    }
  }
  return { upstreams, unknown, conflict: null };
}

function forwardsOf(live: TokenfoldUpstreams, dialects: UpstreamDialect[]): string {
  return dialects.map((dialect) => `${dialect} traffic to ${liveUpstream(live, dialect)}`).join(' and ');
}

/** Refuse repointing that would strand another agent. Static OMP routes count like durable routes. */
export function tokenfoldRestartConflict(
  host: string,
  wanted: TokenfoldUpstreams,
  live: TokenfoldUpstreams | null,
): string | null {
  if (live === null) return null;
  const mismatched = upstreamMismatches(wanted, live);
  if (mismatched.length === 0) return null;
  // Gateway hosts name their upstream per request, so a proxy restart cannot strand their models.
  // omp also writes static routes in models files, so it strands like a durable-route host.
  const others = tokenfoldRoutedHosts(host).filter(
    (id) => id !== host,
  );
  if (others.length === 0) return null;
  return `${host}: the running Tokenfold forwards ${forwardsOf(live, mismatched)}; repointing it would break ${others.join(', ')}.`;
}


/** Point one agent at the proxy, through whichever writer that agent's config needs. */
export async function routeHostOn(host: string, proxyUrl: string = tokenfoldProxyUrl()): Promise<NativeRouteResult> {
  if (host === 'codex' || host === 'claude') {
    const routed = await (host === 'codex' ? routeCodexTokenfold(proxyUrl) : routeClaudeTokenfold(proxyUrl));
    if (routed.ok) {
      const needs = routedTokenfoldUpstreams();
      if (!needs.conflict) saveDeploymentUpstreams(needs.upstreams, tokenfoldProxyPort(proxyUrl));
    }
    return routed;
  }
  // A provider the host keeps in its own catalog needs a block before the endpoint can move.
  const ensured = ensureAgentProviderRoute(host);
  if (!ensured.ok) return { ok: false, detail: ensured.detail };
  if (isNativeRouteHost(host)) return installNativeRoute(host, proxyUrl);
  return { ok: false, detail: `${host} has no Tersio route to put back` };
}

/** Put back every endpoint `routeHostOn` replaced, including the gateway line omp needs. */
export async function routeHostOff(host: string): Promise<NativeRouteResult> {
  if (host === 'codex') return unwrapCodexTokenfold();
  if (host === 'claude') return unwrapClaudeTokenfold();
  if (isNativeRouteHost(host)) return removeNativeRoute(host);
  return { ok: false, detail: `${host} has no Tersio route to put back` };
}

/**
 * Put back a route a third-party writer replaced. A native host still has Tersio's record, so the
 * recorded endpoint proves the drift. A durable host's block belongs to tokenfold, so its own writer
 * restores it and no record is needed. Neither path touches the gateway that overwrote the route.
 */
export async function repairTokenfoldRoute(
  host: string,
  proxyUrl: string = tokenfoldProxyUrl(),
): Promise<NativeRouteResult> {
  const route = readTokenfoldRoute(host, proxyUrl);
  if (!route.measured) return { ok: false, detail: describeTokenfoldRoute(route) };
  if (route.routed) return { ok: true, detail: `${host} already reaches Tokenfold` };
  if (host === 'codex' || host === 'claude') return routeHostOn(host, proxyUrl);
  if (isNativeRouteHost(host)) {
    if (!routeDrifted(host, route)) return { ok: false, detail: describeTokenfoldRoute(route) };
    return installNativeRoute(host, proxyUrl);
  }
  return { ok: false, detail: describeTokenfoldRoute(route) };
}

/** Put back the endpoint Tersio replaced, leaving any newer edit alone. */
export function removeNativeRoute(host: NativeRouteHost): NativeRouteResult {
  const records = nativeRouteRecords(host);
  if (records.length === 0) return { ok: true, detail: `no Tersio route recorded for ${host}` };
  const failed: TokenfoldRouteRecord[] = [];
  for (const record of records) {
    try {
      const text = readFileSync(record.file, 'utf8');
      if (host === 'omp') {
        const hit = ompEndpointLine(text, record.provider, record.model ?? null);
        if (!hit || !sameProxyEndpoint(hit.value, record.written)) continue;
        const lines = text.split(/\r?\n/);
        const line = lines[hit.line]!;
        lines[hit.line] = (line.match(/^\s*/)?.[0] ?? '    ') + 'baseUrl: ' + record.original;
        writeTextAtomic(record.file, lines.join(text.includes('\r\n') ? '\r\n' : '\n'));
      } else if (host === 'dsh') {
        const block = dshProviders(text).find((entry) => entry.name === record.provider && entry.baseLine >= 0);
        if (!block) continue;
        if (!sameProxyEndpoint(block.baseUrl, record.written)) continue;
        const lines = text.split(/\r?\n/);
        const line = lines[block.baseLine];
        if (line === undefined) throw new Error(`${record.file} changed while unwrapping`);
        const indent = line.match(/^\s*/)?.[0] ?? '';
        const comment = line.match(/\s+#.*$/)?.[0] ?? '';
        lines[block.baseLine] = `${indent}baseURL: ${record.original}${comment}`;
        writeTextAtomic(record.file, lines.join(text.includes('\r\n') ? '\r\n' : '\n'));
      } else if (host === 'opencode') {
        if (!record.key) continue;
        const current = readDotted(JSON.parse(stripJsonComments(text)) as Record<string, unknown>, record.key);
        if (typeof current !== 'string' || !sameProxyEndpoint(current, record.written)) continue;
        writeOpencodeEndpoint(record.file, record.key, record.original);
      } else {
        const data = JSON.parse(text) as Record<string, unknown>;
        const providers =
          data.providers && typeof data.providers === 'object' ? (data.providers as Record<string, unknown>) : {};
        const block = providers[record.provider];
        if (!block || typeof block !== 'object') continue;
        const recordBlock = block as Record<string, unknown>;
        const target = record.model ? jsonModelEntry(recordBlock, record.model, record.provider) : recordBlock;
        if (!target) continue;
        const key = endpointKey(target);
        const current = key ? jsonBaseUrl(target) : null;
        if (typeof current !== 'string' || !sameProxyEndpoint(current, record.written)) continue;
        target[key] = record.original;
        writeTextAtomic(record.file, `${JSON.stringify(data, null, 2)}\n`);
      }
    } catch {
      failed.push(record);
    }
  }
  saveRecords(host, failed);
  return failed.length === 0
    ? { ok: true, detail: `${host}: endpoint restored` }
    : {
        ok: false,
        detail: `${host}: ${failed.length} endpoint${failed.length === 1 ? '' : 's'} could not be restored`,
      };
}
