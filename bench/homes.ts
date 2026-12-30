// Scratch Tersio homes for the benchmark runners: a copy of the live settings with the condition's
// changes, and a link to every other live home entry so CodeGraph bundles and Headroom state match.
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tersioSettingsFile } from '../extensions/shared/plugin-settings.ts';
import { tersioHome } from '../extensions/shared/utils.ts';

/** Live home entries a condition home must not share: its own settings, and the SQLite files (a link would give one database two WAL paths). */
const UNSHARED = new Set(['settings.json', 'usage.db', 'usage.db-wal', 'usage.db-shm']);

/** A condition's settings changes. A null value removes the key, so a live per-mode default cannot override a Combo preset. */
export type HomeChanges = Record<string, string | boolean | null>;

/** Every mode off, the base of each condition's changes. */
export const ALL_OFF: HomeChanges = {
  comboDefault: 'off',
  cavemanDefault: 'off',
  rtkDefault: false,
  ponytailDefault: 'off',
  pstackDefault: 'off',
  tokenfoldDefault: 'off',
  codegraphDefault: 'off',
};

/** A Combo preset with the named opt-in layers on: hr is Headroom, ps is pstack, cg is CodeGraph. */
export function presetChanges(level: string, layers: readonly string[]): HomeChanges {
  const cg = layers.includes('cg');
  return {
    // A stored per-mode default wins over the preset, so the scratch home removes the live ones.
    cavemanDefault: null,
    ponytailDefault: null,
    rtkDefault: null,
    comboDefault: level,
    pstackDefault: layers.includes('ps') ? 'on' : 'off',
    tokenfoldDefault: layers.includes('hr') ? 'on' : 'off',
    codegraphDefault: cg ? 'on' : 'off',
    // The map is built once from the fixture commit, so no run may resync it.
    ...(cg ? { codegraphSync: 'manual' } : {}),
  };
}

/** A scratch home for one condition; every live entry outside the unshared set is linked, not copied. */
export function tersioHomeFor(work: string, label: string, changes: HomeChanges): string {
  const home = path.join(work, `tersio-home-${label}`);
  // rm removes links without following them, so an earlier run's home goes and the live home stays.
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  const liveHome = tersioHome();
  for (const name of readdirSync(liveHome)) {
    if (UNSHARED.has(name)) continue;
    const target = path.join(liveHome, name);
    // Windows: a junction needs no privilege; a file link needs Developer Mode or admin, else EPERM stops the run.
    symlinkSync(target, path.join(home, name), statSync(target, { throwIfNoEntry: false })?.isDirectory() ? 'junction' : 'file');
  }
  let live: Record<string, unknown>;
  try {
    live = JSON.parse(readFileSync(tersioSettingsFile(), 'utf8')) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`cannot read ${tersioSettingsFile()}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const hosts = (live.hosts ?? {}) as Record<string, Record<string, unknown>>;
  const settings: Record<string, unknown> = { ...live };
  const omp: Record<string, unknown> = { ...hosts.omp };
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) {
      delete settings[key];
      delete omp[key];
    } else {
      settings[key] = value;
      omp[key] = value;
    }
  }
  settings.hosts = { ...hosts, omp };
  writeFileSync(path.join(home, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`);
  return home;
}
