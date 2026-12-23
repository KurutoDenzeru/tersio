// One settings file for every host; parse failure reads as {} with per-caller defaults, and every write refuses it.

import {existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {homeDir, tersioHome} from './utils.ts';

export const PLUGIN_NAME = '@krtclcdy/tersio';

// The one store both hosts read; this module owns its path.
export function tersioSettingsFile(): string {
  return path.join(tersioHome(), 'settings.json');
}

// Older installs kept these as OMP plugin settings; still read so switching stores does not reset a user's defaults.
// Cached by (path, text) like the settings file: this runs on the per-request compression path.
// One entry per path: the two candidates both exist on some machines and a single slot would thrash.
const legacyCache = new Map<string, { text: string; value: Record<string, unknown> | null }>();
function legacyOmpSettings(): Record<string, unknown> | null {
  const configHome = process.env.XDG_CONFIG_HOME || path.join(homeDir(), '.config');
  for (const p of [
    path.join(homeDir(), '.omp', 'plugins', 'omp-plugins.lock.json'),
    path.join(configHome, 'omp', 'plugins', 'omp-plugins.lock.json'),
  ]) {
    if (!existsSync(p)) continue;
    let text: string;
    try {
      text = readFileSync(p, 'utf8');
    } catch {
      continue;
    }
    const cached = legacyCache.get(p);
    if (cached && cached.text === text) {
      if (cached.value) return cached.value;
      continue;
    }
    let value: Record<string, unknown> | null = null;
    try {
      const config = JSON.parse(text) as { settings?: Record<string, Record<string, unknown>> };
      const values = config.settings?.[PLUGIN_NAME];
      if (values && typeof values === 'object' && !Array.isArray(values)) value = values;
    } catch {
      /* tolerate corrupt file */
    }
    legacyCache.set(p, { text, value });
    if (value) return value;
  }
  return null;
}

// Every mode restore asks for six defaults, so one turn would read and parse the same file six times.
// The parse is what costs, so the text is compared and only a changed text is parsed again.
// A stat cannot decide this: Windows reports a coarse timestamp, so a same-size rewrite inside one
// tick looks unchanged and the previous parse would be served forever.
let settingsCache: { file: string; text: string; value: Record<string, unknown> | null } | null = null;

/** A missing or corrupt file is a miss this process re-checks, never a remembered value. */
function readSettingsFile(): Record<string, unknown> | null {
  const p = tersioSettingsFile();
  let text: string;
  try {
    text = readFileSync(p, 'utf8');
  } catch {
    return null;
  }
  if (settingsCache?.file === p && settingsCache.text === text) return settingsCache.value;
  let value: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    value = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    value = null;
  }
  settingsCache = { file: p, text, value };
  return value;
}

export function readPluginSettings(): Record<string, unknown> {
  const file = readSettingsFile();
  // Never remember that a legacy store was missing: the file's creator is another process, and a
  // long-lived one would serve {} until restart. Two existsSync cost less than a stale answer.
  const legacy = legacyOmpSettings();
  if (!file) return legacy ?? {};
  if (!legacy) return file;
  // The file wins per key, not as a whole: a write that creates only one key must not hide the
  // legacy store, or every other default reads as unset. Host sections merge the same way.
  // Host sections merge field by field: a file entry for one host must not hide the legacy
  // fields beside it, or a partial write reads every other default of that host as unset.
  const legacyHosts = (legacy.hosts as Record<string, unknown> | undefined) ?? {};
  const fileHosts = (file.hosts as Record<string, unknown> | undefined) ?? {};
  const hosts: Record<string, unknown> = { ...legacyHosts };
  for (const [name, section] of Object.entries(fileHosts)) {
    const before = hosts[name];
    hosts[name] =
      before &&
      typeof before === 'object' &&
      !Array.isArray(before) &&
      section &&
      typeof section === 'object' &&
      !Array.isArray(section)
        ? { ...(before as Record<string, unknown>), ...(section as Record<string, unknown>) }
        : section;
  }
  return { ...legacy, ...file, hosts };
}

/** Retention windows the settings store accepts; `0` keeps everything. */
export const RETENTION_DAYS: ReadonlySet<number> = new Set([0, 7, 14, 30, 90, 180, 365]);

/** The retention window from settings. `0`, the default, means no pruning anywhere. */
export function readRetentionDays(): number {
  const days = Number(readPluginSettings().retentionDays);
  return RETENTION_DAYS.has(days) ? days : 0;
}

/** Which agent a session runs on; the settings readers scope the per-host layer with it. */
export type HostScope = 'omp' | 'pi' | 'pig' | 'opencode' | 'dsh' | 'codex' | 'claude';

/** The `hosts.<id>` section of the store, or nothing: the flat keys stay the shared fallback. */
function hostDefaults(host?: HostScope | null): Record<string, unknown> {
  if (!host) return {};
  const hosts = readPluginSettings().hosts;
  const section = (hosts as Record<string, unknown> | undefined)?.[host];
  return section && typeof section === 'object' && !Array.isArray(section) ? (section as Record<string, unknown>) : {};
}

const COMBO_LEVELS = new Set(['off', 'lite', 'balanced', 'max']);
// A settings file written before the rename still names the preset `medium`.
const RETIRED_COMBO_LEVELS = new Set(['medium']);
const CAVEMAN_MODES = new Set([
  'off',
  'lite',
  'full',
  'ultra',
  'megacave',
  'megacave-lite',
  'megacave-full',
  'megacave-ultra',
  'wenyan',
  'wenyan-lite',
  'wenyan-full',
  'wenyan-ultra',
]);
const PONYTAIL_MODES = new Set(['off', 'lite', 'full', 'ultra']);
// Opt-in only: no combo preset writes this, so it never reaches a user who did not ask for it.
const PSTACK_MODES = new Set(['off', 'on']);
// Same opt-in contract as pstack: the binary is the user's own install, the mode only tracks it.
const HEADROOM_MODES = new Set(['off', 'on']);

function readStringDefault(key: string, valid: Set<string>, host?: HostScope | null): string {
  // A host's own section wins, so one agent can run lite while another runs balanced.
  const scoped = hostDefaults(host)[key];
  if (typeof scoped === 'string' && valid.has(scoped)) return scoped;
  const raw = readPluginSettings()[key];
  return typeof raw === 'string' && valid.has(raw) ? raw : 'off';
}

export function readComboDefault(host?: HostScope | null): string {
  const raw = readStringDefault('comboDefault', COMBO_LEVELS, host);
  if (raw !== 'off') return raw;
  const stored = hostDefaults(host).comboDefault ?? readPluginSettings().comboDefault;
  return typeof stored === 'string' && RETIRED_COMBO_LEVELS.has(stored) ? 'lite' : raw;
}

export function readCavemanDefault(host?: HostScope | null): string {
  return readStringDefault('cavemanDefault', CAVEMAN_MODES, host);
}

export function readTrim2Default(host: HostScope): boolean {
  return hostDefaults(host).trim2Default === true;
}

export function readRtkDefault(host?: HostScope | null): boolean {
  const scoped = hostDefaults(host).rtkDefault;
  if (typeof scoped === 'boolean') return scoped;
  const raw = readPluginSettings().rtkDefault;
  return typeof raw === 'boolean' ? raw : false;
}

export function readPonytailDefault(host?: HostScope | null): string {
  return readStringDefault('ponytailDefault', PONYTAIL_MODES, host);
}

export function readPstackDefault(host?: HostScope | null): string {
  return readStringDefault('pstackDefault', PSTACK_MODES, host);
}

export function readHeadroomDefault(host?: HostScope | null): string {
  return readStringDefault('headroomDefault', HEADROOM_MODES, host);
}

function readChoice<T extends string>(key: string, valid: readonly T[], fallback: T, host?: HostScope | null): T {
  const pick = (value: unknown): T | undefined => valid.find((v) => v === value);
  return pick(hostDefaults(host)[key]) ?? pick(readPluginSettings()[key]) ?? fallback;
}

export type LitellmCompression = 'local' | 'gateway' | 'off';

/** Who compresses a `litellm`-provider request; `local` is the behaviour every install already has. */
export const LITELLM_COMPRESSION_MODES: readonly LitellmCompression[] = ['local', 'gateway', 'off'];

export function readLitellmCompression(host?: HostScope | null): LitellmCompression {
  return readChoice('litellmCompression', LITELLM_COMPRESSION_MODES, 'local', host);
}

/** True when the shared default or any host section selects the gateway policy. */
export function litellmGatewayWanted(): boolean {
  if (readLitellmCompression() === 'gateway') return true;
  const hosts = readPluginSettings().hosts;
  if (!hosts || typeof hosts !== 'object' || Array.isArray(hosts)) return false;
  return Object.values(hosts).some(
    (section) =>
      section !== null &&
      typeof section === 'object' &&
      !Array.isArray(section) &&
      (section as Record<string, unknown>).litellmCompression === 'gateway',
  );
}

/** Stack-wide policy: gateway when any host wants it, else the shared choice. */
export function effectiveLitellmCompression(): LitellmCompression {
  return litellmGatewayWanted() ? 'gateway' : readLitellmCompression();
}

/**
 * The file's own keys, with no legacy fallback: a write must never copy another store's settings
 * into this file. Matches `writePluginSettings`, which also reads the file only.
 */
function fileOnlySettings(): Record<string, unknown> {
  const stored = readSettingsFile();
  if (stored) return stored;
  // Unparseable is not empty: re-serializing {} here would erase every key the user had.
  if (existsSync(tersioSettingsFile())) throw new Error(`${tersioSettingsFile()} is not a JSON object; fix or delete it`);
  return {};
}

/** One host's section as this file stores it, without the merged legacy fallback. */
function fileHostSection(stored: Record<string, unknown>, host: HostScope): Record<string, unknown> {
  const hosts = stored.hosts as Record<string, unknown> | undefined;
  const section = hosts?.[host];
  return section && typeof section === 'object' && !Array.isArray(section) ? (section as Record<string, unknown>) : {};
}

/** Whole-file replace through a sibling temp file, so a concurrent reader never sees a half-written store. */
function writeSettingsFile(requested: string, value: Record<string, unknown>): void {
  // A symlinked store is written through; renaming over it would replace the link.
  const file = existsSync(requested) ? realpathSync(requested) : requested;
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    // The replacement keeps the mode of the file it replaces, so a 0600 store is never widened; a new file takes the umask default.
    const mode = statSync(file, { throwIfNoEntry: false })?.mode;
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: 'utf8',
      ...(mode === undefined ? {} : { mode: mode & 0o777 }),
    });
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** Read fresh, change, replace atomically. Throws on a malformed file; a null result writes nothing. */
export function updateSettings(
  mutate: (stored: Record<string, unknown>) => Record<string, unknown> | null,
): void {
  // A clone: the parsed object is also this module's read cache.
  const next = mutate(structuredClone(fileOnlySettings()));
  if (next !== null) writeSettingsFile(tersioSettingsFile(), next);
}

/** Persist the policy for one host, or as the shared default when no host is named. */
export function saveLitellmCompression(host: HostScope | null, value: LitellmCompression): boolean {
  const file = tersioSettingsFile();
  try {
    const stored = fileOnlySettings();
    const next = host
      ? {
          ...stored,
          hosts: {
            ...(stored.hosts as Record<string, unknown> | undefined),
            // The file's own host section, never hostDefaults(): that one reads the merged stores,
            // and a write must not copy legacy values in behind the user's back.
            [host]: { ...fileHostSection(stored, host), litellmCompression: value },
          },
        }
      : { ...stored, litellmCompression: value };
    writeSettingsFile(file, next);
    return true;
  } catch {
    return false;
  }
}

/** The managed gateway's own knobs, written by `tersio litellm set` and read by the runtime. */
export const LITELLM_GATEWAY_SETTING_KEYS = [
  'litellmGatewayPort',
  'litellmCompressorPort',
  'litellmGatewayConfig',
] as const;

/** Enable or disable the managed gateway; read by `tersio litellm` and doctor, never by a request. */
export function saveLitellmGatewayEnabled(enabled: boolean): boolean {
  return saveLitellmGatewaySetting('litellmGatewayEnabled', enabled);
}

export function saveLitellmGatewaySetting(key: string, value: string | number | boolean): boolean {
  const file = tersioSettingsFile();
  try {
    writeSettingsFile(file, { ...fileOnlySettings(), [key]: value });
    return true;
  } catch {
    return false;
  }
}

// Zero-manual indexing is the feature, so CodeGraph is on unless the user turns it off.
export function readCodegraphDefault(host?: HostScope | null): 'on' | 'off' {
  return readChoice('codegraphDefault', ['on', 'off'], 'on', host);
}

export type CodegraphSyncMode = 'live' | '5m' | '15m' | '1h' | 'manual';
export const CODEGRAPH_SYNC_MODES: readonly CodegraphSyncMode[] = ['live', '5m', '15m', '1h', 'manual'];

// Global, not per-host: one index per repository serves every agent that opens it.
export function readCodegraphSync(): CodegraphSyncMode {
  return readChoice('codegraphSync', CODEGRAPH_SYNC_MODES, 'live');
}

/** Whether the footer status line shows; on unless a host section or the flat key says false. */
export function readStatusVisible(host?: HostScope | null): boolean {
  const scoped = hostDefaults(host).statusVisible;
  if (typeof scoped === 'boolean') return scoped;
  const raw = readPluginSettings().statusVisible;
  return typeof raw === 'boolean' ? raw : true;
}

/** Persist this host's choice only; another agent keeps its own. */
export function saveStatusVisible(host: HostScope, visible: boolean): boolean {
  const file = tersioSettingsFile();
  try {
    // The file's own values, never the merged store: a write must not snapshot legacy defaults.
    const stored = fileOnlySettings();
    const next = {
      ...stored,
      hosts: {
        ...(stored.hosts as Record<string, unknown> | undefined),
        [host]: { ...fileHostSection(stored, host), statusVisible: visible },
      },
    };
    writeSettingsFile(file, next);
    return true;
  } catch {
    return false;
  }
}

export function isComboSetupComplete(): boolean {
  return readPluginSettings().comboSetupComplete === true;
}

const COMBO_MODE_DEFAULTS = {
  off: { cavemanDefault: 'off', rtkDefault: false, ponytailDefault: 'off' },
  lite: { cavemanDefault: 'lite', rtkDefault: true, ponytailDefault: 'lite' },
  balanced: { cavemanDefault: 'full', rtkDefault: true, ponytailDefault: 'full' },
  max: { cavemanDefault: 'ultra', rtkDefault: true, ponytailDefault: 'ultra' },
} as const;

export interface SavedModeState {
  level: string;
  caveman: string;
  rtk: string;
  ponytail: string;
  pstack: string;
  headroom: string;
}

/**
 * A session change becomes the next session's default. OMP's Headroom override changes only
 * when explicitly requested, without changing the shared default for other hosts.
 */
export function saveModeState(host: HostScope, state: SavedModeState, writeHeadroom = false): boolean {
  const file = tersioSettingsFile();
  try {
    // Same rule as the other writers: only this file's values are re-serialized.
    const stored = fileOnlySettings();
    const patch: Record<string, unknown> = {
      cavemanDefault: state.caveman,
      rtkDefault: state.rtk === 'on',
      ponytailDefault: state.ponytail,
      pstackDefault: state.pstack,
    };
    if (host !== 'omp') patch.headroomDefault = state.headroom;
    // `custom` is derived from the three modes; storing it would make the preset reader fall back to off.
    if (state.level !== 'custom') patch.comboDefault = state.level;
    const hostPatch = host === 'omp' && writeHeadroom ? { ...patch, headroomDefault: state.headroom } : patch;
    const next = {
      ...stored,
      ...patch,
      comboSetupComplete: true,
      hosts: {
        ...(stored.hosts as Record<string, unknown> | undefined),
        [host]: { ...fileHostSection(stored, host), ...hostPatch },
      },
    };
    writeSettingsFile(file, next);
    return true;
  } catch {
    return false;
  }
}

export function saveComboSetup(level: string, host?: HostScope | null): boolean {
  if (!(level in COMBO_MODE_DEFAULTS)) return false;
  const patch = { comboDefault: level, ...COMBO_MODE_DEFAULTS[level as keyof typeof COMBO_MODE_DEFAULTS] };
  try {
    // Only this file's values are re-serialized; the legacy store stays where it is.
    const stored = fileOnlySettings();
    // A host scope writes its own section, so this agent's preset never becomes every agent's.
    const next = host
      ? {
          ...stored,
          hosts: {
            ...(stored.hosts as Record<string, unknown> | undefined),
            [host]: { ...fileHostSection(stored, host), ...patch },
          },
        }
      : { ...stored, ...patch };
    writeSettingsFile(tersioSettingsFile(), { ...next, comboSetupComplete: true });
    return true;
  } catch {
    return false;
  }
}

/** The agents that load the CodeGraph extension; one list for the CLI, the dashboard, MCP and the installer. */
export const CODEGRAPH_HOSTS = ['omp', 'pi', 'pig', 'opencode'] as const;

export function supportsCodegraph(host: string): boolean {
  return (CODEGRAPH_HOSTS as readonly string[]).includes(host);
}

/**
 * Codex loads no CodeGraph extension, but its edit-sync hook rides the same flag; DeepSeek Harness and
 * Claude Code reach the search through the Tersio MCP tool their bundle mounts. All answer the mode.
 */
export function codegraphReachable(host: string): boolean {
  return supportsCodegraph(host) || host === 'codex' || host === 'dsh' || host === 'claude';
}
