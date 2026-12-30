// `/prompts:*` and the shell fallback read and write the same session defaults as the MCP tool.
import {
  CAVEMAN_DEFAULTS,
  CODEGRAPH_DEFAULTS,
  COMBO_DEFAULTS,
  TOKENFOLD_DEFAULTS,
  PONYTAIL_DEFAULTS,
  PSTACK_DEFAULTS,
  RTK_DEFAULTS,
} from './common.ts';
import { parseHostArg } from './hosts.ts';
import type { HostDefaultField, Profile } from './profile.ts';
import { applyComboPreset, formatProfile, saveHostDefaults, storedProfile, writePluginSettings } from './profile.ts';
import { normalizeMode } from '../extensions/shared/session-state.ts';
import type { HostId } from '../extensions/shared/host-caps.ts';
import {
  CODEGRAPH_SYNC_MODES,
  type CodegraphSyncMode,
  codegraphReachable,
} from '../extensions/shared/plugin-settings.ts';

type ModeName = 'combo' | 'caveman' | 'rtk' | 'ponytail' | 'pstack' | 'tokenfold' | 'codegraph' | 'codegraph-sync';
const MODES = new Set<ModeName>([
  'combo',
  'caveman',
  'rtk',
  'ponytail',
  'pstack',
  'tokenfold',
  'codegraph',
  'codegraph-sync',
]);

function positional(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--host') {
      i += 1;
      continue;
    }
    if (!arg.startsWith('-')) out.push(arg);
  }
  return out;
}

function booleanMode(value: string): 'on' | 'off' | null {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'on' || normalized === 'true' || normalized === 'enable' || normalized === 'enabled') return 'on';
  if (normalized === 'off' || normalized === 'false' || normalized === 'disable' || normalized === 'disabled')
    return 'off';
  return null;
}

/** OMP uses a session-only transport, not a durable route; unsupported traffic can bypass it. */
export const OMP_SESSION_TOKENFOLD_NOTE =
  'OMP Tokenfold uses a session-only transport for payload compression without replacing providers: OpenAI Completions and Responses, Anthropic Messages, Google Generative AI, Codex and OpenRouter; custom providers without payload events, discovery, prewarm, judgment, Vertex, and other unsupported APIs may bypass it; response-dependent streaming features are limited; permanent OMP routes stay disabled, and existing routes may still send traffic';

/** Configured defaults are not evidence that an OMP session enabled Tokenfold. */
export function formatModesProfile(profile: Profile, host: HostId | null | undefined): string {
  const formatted = formatProfile(profile);
  return profile.tokenfoldDefault === 'on' && (!host || host === 'omp')
    ? `${formatted}; configured default only, not current session state; ${OMP_SESSION_TOKENFOLD_NOTE}`
    : formatted;
}

export async function runModes(argv: string[]): Promise<void> {
  let host: HostId | undefined;
  try {
    host = parseHostArg(argv);
  } catch (error) {
    console.error(`[fail] ${(error as Error).message}`);
    process.exitCode = 1;
    return;
  }
  const words = positional(argv);
  const current = await storedProfile(host ?? null);
  const mode = words[0]?.toLowerCase() as ModeName | undefined;
  const value = words[1]?.toLowerCase();
  if (mode && !MODES.has(mode)) {
    console.error(`[fail] unknown mode: ${mode}`);
    process.exitCode = 1;
    return;
  }
  if (mode === 'codegraph' && host && !codegraphReachable(host)) {
    console.error(`[fail] codegraph is not supported for ${host}`);
    process.exitCode = 1;
    return;
  }
  // A bare mode word, an absent one, and `status` all read the same line and write nothing.
  if (!mode || !value || value === 'status') {
    console.log(`Current session defaults${host ? ` for ${host}` : ''}: ${formatModesProfile(current, host)}`);
    return;
  }
  if (mode === 'combo' && (value === 'help' || value === '?')) {
    console.log('Combo presets: off, lite, balanced, max. lite/balanced/max set caveman, RTK, and Ponytail together.');
    return;
  }

  let next: Profile = current;
  const fields: HostDefaultField[] = [];
  if (mode === 'combo') {
    const level = value === 'ultra' ? 'max' : value === 'full' ? 'balanced' : value === 'medium' ? 'lite' : value;
    if (!COMBO_DEFAULTS.has(level)) {
      console.error(`[fail] invalid combo level: ${value}`);
      process.exitCode = 1;
      return;
    }
    next = applyComboPreset(current, level);
    fields.push('comboDefault', 'cavemanDefault', 'rtkDefault', 'ponytailDefault');
  } else if (mode === 'caveman') {
    const normalized = normalizeMode('caveman', value);
    if (!normalized || !CAVEMAN_DEFAULTS.has(normalized)) {
      console.error(`[fail] invalid caveman level: ${value}`);
      process.exitCode = 1;
      return;
    }
    next = { ...current, cavemanDefault: normalized };
    fields.push('cavemanDefault');
  } else if (mode === 'ponytail') {
    const normalized = normalizeMode('ponytail', value);
    if (!normalized || !PONYTAIL_DEFAULTS.has(normalized)) {
      console.error(`[fail] invalid ponytail level: ${value}`);
      process.exitCode = 1;
      return;
    }
    next = { ...current, ponytailDefault: normalized };
    fields.push('ponytailDefault');
  } else if (mode === 'codegraph-sync') {
    if (!(CODEGRAPH_SYNC_MODES as readonly string[]).includes(value)) {
      console.error(`[fail] invalid codegraph-sync value: ${value}. Valid: ${CODEGRAPH_SYNC_MODES.join(', ')}`);
      process.exitCode = 1;
      return;
    }
    // One project-wide watcher schedule, so no agent section can hold it.
    if (host) {
      console.error('[fail] codegraph-sync applies to every agent; drop --host');
      process.exitCode = 1;
      return;
    }
    next = { ...current, codegraphSync: value as CodegraphSyncMode };
  } else if (['rtk', 'pstack', 'tokenfold', 'codegraph'].includes(mode)) {
    const toggled = booleanMode(value);
    const valid =
      mode === 'rtk'
        ? RTK_DEFAULTS
        : mode === 'pstack'
          ? PSTACK_DEFAULTS
          : mode === 'codegraph'
            ? CODEGRAPH_DEFAULTS
            : TOKENFOLD_DEFAULTS;
    if (!toggled || !valid.has(toggled)) {
      console.error(`[fail] invalid ${mode} value: ${value}`);
      process.exitCode = 1;
      return;
    }
    if (mode === 'rtk') next = { ...current, rtkDefault: toggled === 'on' };
    else if (mode === 'pstack') next = { ...current, pstackDefault: toggled };
    else if (mode === 'codegraph') next = { ...current, codegraphDefault: toggled };
    else next = { ...current, tokenfoldDefault: toggled };
    fields.push(
      mode === 'rtk'
        ? 'rtkDefault'
        : mode === 'pstack'
          ? 'pstackDefault'
          : mode === 'codegraph'
            ? 'codegraphDefault'
            : 'tokenfoldDefault',
    );
  }

  try {
    if (host) await saveHostDefaults(host, fields, next, { quiet: true });
    else await writePluginSettings(next, mode === 'codegraph-sync' ? ['codegraphSync'] : fields, { quiet: true });
  } catch (error) {
    console.error(`[fail] ${(error as Error).message}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Session defaults${host ? ` for ${host}` : ''} saved: ${formatModesProfile(next, host)}`);
}
