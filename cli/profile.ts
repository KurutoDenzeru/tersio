// cli/profile.ts — session-start defaults and the display-currency default,
import {existsSync, promises as fs, readFileSync} from 'node:fs';
import path from 'node:path';
import type {WriteOptions} from './common.ts';
import {
    ACCENT_DEFAULTS,
    CAVEMAN_DEFAULTS,
    CODEGRAPH_DEFAULTS,
    COMBO_PRESET_MODES,
    TOKENFOLD_DEFAULTS,
    PACKAGE_NAME,
    PONYTAIL_DEFAULTS,
    PSTACK_DEFAULTS,
    verbose,
} from './common.ts';
import os from 'node:os';
import type {CurrencyCode} from './currency.ts';
import {DEFAULT_CURRENCY, isCurrencyCode} from './currency.ts';
import {recordActivity} from './activity.ts';
import type {HostId} from '../extensions/shared/host-caps.ts';
import type {CodegraphSyncMode} from '../extensions/shared/plugin-settings.ts';
import {
    CODEGRAPH_SYNC_MODES,
    readPluginSettings,
    readPonytailDefault,
    readRtkDefault,
    tersioSettingsFile,
    updateSettings,
} from '../extensions/shared/plugin-settings.ts';
import {claudePluginInstalled, setClaudeRtkHook} from '../extensions/shared/claude-state.ts';

function readTextIfExistsSync(file: string): string | null {
  try {
    return existsSync(file) ? readFileSync(file, 'utf8') : null;
  } catch {
    return null;
  }
}

interface Profile {
  comboDefault: string;
  cavemanDefault: string;
  rtkDefault: boolean;
  trim2Default: boolean;
  ponytailDefault: string;
  pstackDefault: string;
  tokenfoldDefault: string;
  codegraphDefault: string;
  codegraphSync: CodegraphSyncMode;
  currency: CurrencyCode;
  backupSchedule: BackupSchedule;
  /** How long usage rows are kept, in days. `0` keeps everything. */
  retentionDays: number;
  // The dashboard's Developer tools switch and accent. Both live here, not in browser storage, so they survive a new port and a new browser: the dashboard binds a fresh origin each run.
  devTools: boolean;
  accent: string;
  /** The rail's expanded width in px, from the dashboard's drag handle. */
  sidebarWidth: number;
  sidebarOpen: boolean;
  // Empty means the built-in default.
  subagentMarkers: string[];
}

export type BackupSchedule = 'manual' | 'daily' | 'weekly' | 'monthly';
export const BACKUP_SCHEDULES: ReadonlySet<string> = new Set(['manual', 'daily', 'weekly', 'monthly']);

/** The retention windows a reader picks from; `0` is forever. */
export const RETENTION_DAYS: ReadonlySet<number> = new Set([0, 7, 14, 30, 90, 180, 365]);

function defaultProfile(): Profile {
  return {
    comboDefault: 'off',
    cavemanDefault: 'off',
    rtkDefault: false,
    trim2Default: false,
    ponytailDefault: 'off',
    pstackDefault: 'off',
    tokenfoldDefault: 'off',
    codegraphDefault: 'on',
    codegraphSync: 'live',
    currency: DEFAULT_CURRENCY,
    backupSchedule: 'monthly',
    retentionDays: 0,
    devTools: false,
    accent: 'emerald',
    sidebarWidth: 216,
    sidebarOpen: true,
    subagentMarkers: [],
  };
}

/** The rail keeps enough room for a label and never eats the page. */
function clampSidebarWidth(px: number): number {
  return Math.min(420, Math.max(180, Math.round(px)));
}

interface StoredSettings {
  comboDefault?: unknown;
  cavemanDefault?: unknown;
  rtkDefault?: unknown;
  trim2Default?: unknown;
  ponytailDefault?: unknown;
  pstackDefault?: unknown;
  tokenfoldDefault?: unknown;
  codegraphDefault?: unknown;
  codegraphSync?: unknown;
  hosts?: unknown;
  currency?: unknown;
  backupSchedule?: unknown;
  retentionDays?: unknown;
  devTools?: unknown;
  accent?: unknown;
  sidebarWidth?: unknown;
  sidebarOpen?: unknown;
  subagentMarkers?: unknown;
}

/**
 * Seed from OMP settings so pre-~/.tersio installs keep values. Sync: awaiting let piped stdin beat
 * `ask()`. A host section, when named, wins over the flat keys.
 */
function storedProfileSync(host?: HostId | null): Profile {
  const base = defaultProfile();
  const stored = mergedStored();
  if (!stored) return base;
  applyStored(base, stored);
  // Trim-2 is host-only, even if an unrelated flat key exists.
  base.trim2Default = false;
  if (host) {
    const section = (stored.hosts as Record<string, Record<string, unknown>> | undefined)?.[host];
    if (section) applyStored(base, section as StoredSettings);
  }
  return base;
}

/**
 * The file wins per key rather than as a whole: a partial write such as `tersio litellm policy`
 * creates a one-key file, and an all-or-nothing read would then report every other default unset.
 */
function mergedStored(): StoredSettings | null {
  // One merge for every reader: re-deriving it here would let the two stores diverge.
  const merged = readPluginSettings();
  if (Object.keys(merged).length > 0) return merged as StoredSettings;
  return null;
}

function applyStored(base: Profile, stored: StoredSettings): void {
  if (typeof stored.comboDefault === 'string' && stored.comboDefault in COMBO_PRESET_MODES)
    base.comboDefault = stored.comboDefault;
  if (typeof stored.cavemanDefault === 'string' && CAVEMAN_DEFAULTS.has(stored.cavemanDefault))
    base.cavemanDefault = stored.cavemanDefault;
  if (typeof stored.rtkDefault === 'boolean') base.rtkDefault = stored.rtkDefault;
  if (typeof stored.trim2Default === 'boolean') base.trim2Default = stored.trim2Default;
  if (typeof stored.ponytailDefault === 'string' && PONYTAIL_DEFAULTS.has(stored.ponytailDefault))
    base.ponytailDefault = stored.ponytailDefault;
  if (typeof stored.pstackDefault === 'string' && PSTACK_DEFAULTS.has(stored.pstackDefault))
    base.pstackDefault = stored.pstackDefault;
  if (typeof stored.tokenfoldDefault === 'string' && TOKENFOLD_DEFAULTS.has(stored.tokenfoldDefault))
    base.tokenfoldDefault = stored.tokenfoldDefault;
  if (typeof stored.codegraphDefault === 'string' && CODEGRAPH_DEFAULTS.has(stored.codegraphDefault))
    base.codegraphDefault = stored.codegraphDefault;
  if (
    typeof stored.codegraphSync === 'string' &&
    (CODEGRAPH_SYNC_MODES as readonly string[]).includes(stored.codegraphSync)
  )
    base.codegraphSync = stored.codegraphSync as CodegraphSyncMode;
  if (typeof stored.currency === 'string' && isCurrencyCode(stored.currency.trim().toUpperCase())) {
    base.currency = stored.currency.trim().toUpperCase() as CurrencyCode;
  }
  if (typeof stored.backupSchedule === 'string' && BACKUP_SCHEDULES.has(stored.backupSchedule)) {
    base.backupSchedule = stored.backupSchedule as BackupSchedule;
  }
  if (typeof stored.retentionDays === 'number' && RETENTION_DAYS.has(stored.retentionDays)) {
    base.retentionDays = stored.retentionDays;
  }
  if (typeof stored.devTools === 'boolean') base.devTools = stored.devTools;
  if (typeof stored.accent === 'string' && ACCENT_DEFAULTS.has(stored.accent)) base.accent = stored.accent;
  if (typeof stored.sidebarWidth === 'number') base.sidebarWidth = clampSidebarWidth(stored.sidebarWidth);
  if (typeof stored.sidebarOpen === 'boolean') base.sidebarOpen = stored.sidebarOpen;
  if (Array.isArray(stored.subagentMarkers)) {
    // An empty marker would match every turn.
    base.subagentMarkers = stored.subagentMarkers.filter((m): m is string => typeof m === 'string' && m.trim() !== '');
  }
}
function stripRetiredRoutingDefaults(stored: StoredSettings): void {
  delete (stored as Record<string, unknown>).routingDefault;
  if (!stored.hosts || typeof stored.hosts !== 'object') return;
  for (const section of Object.values(stored.hosts)) {
    if (section && typeof section === 'object') delete (section as Record<string, unknown>).routingDefault;
  }
}

async function storedProfile(host?: HostId | null): Promise<Profile> {
  return storedProfileSync(host);
}
/** Older files nest the values under settings[PACKAGE_NAME]; a write flattens them. */
function unwrapStored(raw: Record<string, unknown>): Record<string, unknown> {
  const nested = (raw.settings as Record<string, Record<string, unknown>> | undefined)?.[PACKAGE_NAME];
  return nested ?? raw;
}


function parseStored(raw: string | null): StoredSettings | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return unwrapStored(parsed as Record<string, unknown>) as StoredSettings;
  } catch {
    return null;
  }
}

// Upstream Ponytail's pi extension reads its own config for the session default, so the saved default is mirrored there. Without it a headless pi session starts at upstream's default and never injects.
function ponytailConfigFile(): string {
  const base = (process.env.XDG_CONFIG_HOME || '').trim() || path.join(os.homedir(), '.config');
  return path.join(base, 'ponytail', 'config.json');
}

async function mirrorPonytailDefault(mode: string, options: WriteOptions): Promise<void> {
  const file = ponytailConfigFile();
  if (options.dryRun) {
    if (verbose && !options.quiet) console.log(`  [dry-run] would write the Ponytail default to ${file}`);
    return;
  }
  try {
    const existing = JSON.parse(readTextIfExistsSync(file) ?? '{}') as Record<string, unknown>;
    if (existing.defaultMode === mode) return;
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `${JSON.stringify({ ...existing, defaultMode: mode }, null, 2)}\n`, 'utf8');
    // A mirror of the session default, not a save of its own; the settings write above is the report.
    if (verbose) console.log(`  [write] Ponytail default in ${file}`);
  } catch {
    /* upstream's config is best-effort; its own default stands */
  }
}

/** The hook follows what Claude resolves to, never the raw request, which may say `inherit`. */
function syncClaudeRtkHook(): void {
  if (claudePluginInstalled()) setClaudeRtkHook(readRtkDefault('claude'));
}

// Persist profile where every host reads it. `omp plugin config get` no longer reports it; `tersio settings` does.
async function writePluginSettings(
  profile: Profile,
  changed: ReadonlyArray<keyof Profile>,
  options: WriteOptions,
  opts: { mirrorPonytail?: string; report?: (line: string) => void } = {},
): Promise<void> {
  const file = tersioSettingsFile();
  if (options.dryRun) {
    if (verbose && !options.quiet) console.log(`  [dry-run] would write session defaults to ${file}`);
    return;
  }
  // Only the keys this call chose: the rest of `profile` may be older than the file.
  const patch: Record<string, unknown> = {};
  for (const key of changed) {
    const value: unknown = profile[key];
    // Trim-2 is host-only, and the shared store never holds `inherit`.
    if (key !== 'trim2Default' && value !== 'inherit') patch[key] = value;
  }
  let modesChanged = false as boolean;
  updateSettings((raw) => {
    const stored = unwrapStored(raw);
    stripRetiredRoutingDefaults(stored as StoredSettings);
    // Only a mode write is a session default; an accent or currency save is not, and would mislabel one.
    modesChanged =
      Object.keys(stored).length === 0 || CONFIG_KEYS.some((key) => key in patch && stored[key] !== patch[key]);
    return { ...stored, ...patch, comboSetupComplete: true };
  });
  if ('rtkDefault' in patch) syncClaudeRtkHook();
  if (modesChanged) recordActivity('mode', 'Session defaults saved', formatProfile(profile));
  // A report that collects prints this line in its own band; otherwise it prints here.
  if (!options.quiet) (opts.report ?? console.log)('⚙️ Session defaults saved');
  await mirrorPonytailDefault(opts.mirrorPonytail ?? readPonytailDefault(), options);
}

/** The mode fields a host section can carry. */
export type HostDefaultField =
  | 'trim2Default'
  | 'comboDefault'
  | 'cavemanDefault'
  | 'rtkDefault'
  | 'ponytailDefault'
  | 'pstackDefault'
  | 'codegraphDefault'
  | 'tokenfoldDefault';

/** A host's own section wins over the shared defaults, and only the fields the request chose land in it, so a later shared change still reaches the agent. */
export async function saveHostDefaults(
  host: HostId,
  fields: ReadonlyArray<HostDefaultField>,
  profile: Profile,
  options: WriteOptions,
): Promise<void> {
  const file = tersioSettingsFile();
  if (options.dryRun) {
    if (verbose && !options.quiet) console.log(`  [dry-run] would write session defaults for ${host} to ${file}`);
    return;
  }
  updateSettings((raw) => {
    const flat = unwrapStored(raw);
    stripRetiredRoutingDefaults(flat as StoredSettings);
    const hosts = { ...(flat.hosts as Record<string, Record<string, unknown>> | undefined) };
    const merged: Record<string, unknown> = { ...hosts[host] };
    for (const field of new Set(fields)) {
      const value: unknown = profile[field];
      // `inherit`, or a value the shared store already holds, is inheritance and not an override.
      if (value === 'inherit' || (field !== 'trim2Default' && flat[field] === value)) delete merged[field];
      else merged[field] = value;
    }
    if (Object.keys(merged).length > 0) hosts[host] = merged;
    else delete hosts[host];
    return { ...flat, hosts };
  });
  // Claude's RTK hook is a settings entry, not a mode body, so the stored toggle has to move it.
  if (host === 'claude' && fields.includes('rtkDefault')) syncClaudeRtkHook();
  recordActivity('mode', `Session defaults for ${host} saved`, formatProfile(profile));
  // The shared write already said the file was saved; this line only adds which agent got its own section.
  if (!options.quiet && verbose) console.log(`  ⚙️ Session defaults saved for ${host}`);
}

function formatProfile(profile: Profile): string {
  // A hand-set mode no longer matches its preset, so the label says custom instead of a level it lost.
  return `combo=${comboLevelOf(profile)} (caveman=${profile.cavemanDefault} · rtk=${profile.rtkDefault ? 'on' : 'off'} · ponytail=${profile.ponytailDefault} · pstack=${profile.pstackDefault} · tokenfold=${profile.tokenfoldDefault}) · codegraph=${profile.codegraphDefault} · codegraph sync=${profile.codegraphSync}`;
}

/** The mode keys a harness exposes, in the order the status line prints them. */
export const CONFIG_KEYS = [
  'comboDefault',
  'cavemanDefault',
  'rtkDefault',
  'ponytailDefault',
  'pstackDefault',
  'tokenfoldDefault',
  'codegraphDefault',
] as const;
type ConfigKey = (typeof CONFIG_KEYS)[number];
const CONFIG_SETS: Partial<Record<ConfigKey, Set<string>>> = {
  comboDefault: new Set(Object.keys(COMBO_PRESET_MODES)),
  cavemanDefault: CAVEMAN_DEFAULTS,
  ponytailDefault: PONYTAIL_DEFAULTS,
  pstackDefault: PSTACK_DEFAULTS,
  tokenfoldDefault: TOKENFOLD_DEFAULTS,
  codegraphDefault: CODEGRAPH_DEFAULTS,
};

/** Each mode's effective value and its source: this agent's section, the shared store, the default, or an invalid raw value. */
export function configEntries(
  host: HostId | null,
): Array<{ key: ConfigKey; value: string | boolean; source: 'override' | 'inherited' | 'default' | 'invalid' }> {
  const stored = parseStored(readTextIfExistsSync(tersioSettingsFile())) ?? {};
  const flat = stored as Record<string, unknown>;
  const own = (host ? (stored.hosts as Record<string, Record<string, unknown>> | undefined)?.[host] : undefined) ?? {};
  // SAFETY: the stored section may hold the literal 'inherit' or invalid values, which the Profile type omits; the reader validates each below.
  const effective = storedProfileSync(host) as unknown as Record<string, string | boolean>;
  return CONFIG_KEYS.map((key) => {
    const overridden = own[key] !== undefined && own[key] !== 'inherit';
    const inherited = flat[key] !== undefined && flat[key] !== 'inherit';
    const raw = overridden ? own[key] : inherited ? flat[key] : undefined;
    const valid =
      raw === undefined || (CONFIG_SETS[key] ? CONFIG_SETS[key]!.has(String(raw)) : typeof raw === 'boolean');
    return {
      key,
      value: effective[key],
      source: raw === undefined ? 'default' : !valid ? 'invalid' : overridden ? 'override' : 'inherited',
    };
  });
}

export { clampSidebarWidth, defaultProfile, formatProfile, storedProfile, storedProfileSync, writePluginSettings };
export type { Profile };

/** A combo level writes the three modes it owns, so the level names the preset that produced them. */
export function applyComboPreset(profile: Profile, level: string): Profile {
  const preset = COMBO_PRESET_MODES[level] ?? COMBO_PRESET_MODES.off;
  return {
    ...profile,
    comboDefault: level,
    cavemanDefault: preset.caveman,
    rtkDefault: preset.rtk,
    ponytailDefault: preset.ponytail,
  };
}

/** The level a status line may claim: a preset only while the three modes it owns still match it. */
export function comboLevelOf(profile: Profile): string {
  const { comboDefault, cavemanDefault, rtkDefault, ponytailDefault } = profile;
  const preset = COMBO_PRESET_MODES[comboDefault];
  const matches =
    preset !== undefined &&
    preset.caveman === cavemanDefault &&
    preset.rtk === rtkDefault &&
    preset.ponytail === ponytailDefault;
  return matches ? comboDefault : 'custom';
}

/** The status line the CLI prints, read from the persisted profile. Same glyphs as formatStatus, without its COMBO word. */
export function formatCliStatus(profile: Profile): string {
  const level = comboLevelOf(profile);
  const rtk = profile.rtkDefault ? 'on' : 'off';
  if (
    level === 'off' &&
    profile.cavemanDefault === 'off' &&
    rtk === 'off' &&
    profile.ponytailDefault === 'off' &&
    profile.pstackDefault === 'off' &&
    profile.tokenfoldDefault === 'off' &&
    profile.codegraphDefault === 'off'
  )
    return '🧩 OFF';
  const label = level === 'off' || level === 'custom' ? 'CUSTOM' : level.toUpperCase();
  return `🧩 ${label} | 🪨 caveman:${profile.cavemanDefault.toUpperCase()} | 🗜️ rtk:${rtk.toUpperCase()} | 🍃 tokenfold:${profile.tokenfoldDefault.toUpperCase()} | 🧠 ponytail:${profile.ponytailDefault.toUpperCase()} | 🥔 pstack:${profile.pstackDefault.toUpperCase()} | 🕸️ codegraph:${profile.codegraphDefault.toUpperCase()}`;
}
