// State rows in the usage ledger, one per key: update check, rtk heads, and the doctor report. Each key migrates from its old file.
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { cacheDelete, cacheGet, cacheKeys, cachePut, cachePutIfAbsent, usageLedgerFile } from './cache-store.ts';
import { sqliteExec } from './sqlite.ts';
import { tersioHome } from './utils.ts';

export interface TersioState {
  /** The newest release any source named, its source, and the registry's own tag. */
  updateCheck?: { latest?: string; source?: 'npm' | 'github'; npm?: string | null; lastCheck?: number };
  /** The upstream release the installed Caveman body came from, so a newer body is traceable. */
  cavemanUpstream?: { tag: string; at: number };
  /** Cadence of the dashboard's background check. Off leaves it to an explicit click. */
  updateSchedule?: 'off' | 'daily' | 'weekly' | 'monthly';
  /** A release the operator skipped, so the prompt stops naming it. */
  updateSkip?: string;
  /** Epoch ms until which the prompt stays hidden. */
  updateSnoozeUntil?: number;
  rtkEligible?: { version?: string; heads?: string[]; sig?: string };
  diag?: unknown;
  /** The endpoint each host had before Tersio routed it through Tokenfold. */
  tokenfoldRoutes?: Record<string, TokenfoldRouteRecord[]>;
}

/** One config line Tersio changed: enough to put the endpoint back without touching newer edits. */
export interface TokenfoldRouteRecord {
  file: string;
  provider: string;
  /** The model entry whose own endpoint was rewritten, when it was not the provider's. */
  model?: string;
  /**
   * The dotted key inside the provider block that holds the endpoint, when it is nested. For Claude, present
   * only when the original came from settings.json, so undo puts it back.
   */
  key?: string;
  original: string;
  written: string;
}

/** One cache row per key, so two processes patching different keys never overwrite each other. */
const STATE_PREFIX = 'state.';
/** The single JSON row older builds wrote for every key at once. */
const LEGACY_STATE_KEY = 'state';

/** The loose file an older build wrote; kept for the one-time import below. */
export function tersioStateFile(): string {
  return path.join(tersioHome(), 'state.json');
}

/** A JSON object, or null for anything else. */
function objectOf(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Write each named key to its own row; an undefined value deletes the row. False when a row was not stored. */
function putKeys(patch: Record<string, unknown>): boolean {
  let stored = true;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) cacheDelete(`${STATE_PREFIX}${key}`);
    else stored = cachePut(`${STATE_PREFIX}${key}`, JSON.stringify(value)) && stored;
  }
  return stored;
}

/** Fold a legacy reset timestamp into usage.db's meta table, where the reset watermark now lives; the later one wins. False when it was not stored. */
function moveReset(value: unknown): boolean {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return true;
  try {
    const db = usageLedgerFile();
    mkdirSync(path.dirname(db), { recursive: true });
    sqliteExec(
      db,
      `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);` +
        `INSERT INTO meta (k, v) VALUES ('reset_at', ${Math.floor(value)})` +
        ` ON CONFLICT(k) DO UPDATE SET v = MAX(CAST(v AS INTEGER), CAST(excluded.v AS INTEGER));`,
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Copy a legacy object's keys into per-key rows without replacing a row another process already wrote.
 * True only when every key and the reset watermark were stored, so the caller may drop the legacy copy.
 */
function adoptLegacy(legacy: Record<string, unknown>): boolean {
  const { reset, ...keys } = legacy;
  let stored = true;
  for (const [key, value] of Object.entries(keys)) {
    if (value === undefined) continue;
    const text = JSON.stringify(value);
    const row = `${STATE_PREFIX}${key}`;
    // Absent-only: a later writer's row is newer than the legacy copy. Without SQLite the value still lives in memory.
    if (cachePutIfAbsent(row, text) === null) {
      cachePut(row, text);
      stored = false;
    }
  }
  return moveReset(reset) && stored;
}

/** Split the single row, or else the loose file, an older build wrote into per-key rows, then remove it once every key is stored. */
function splitLegacy(): void {
  const row = cacheGet(LEGACY_STATE_KEY);
  if (row !== null) {
    if (adoptLegacy(objectOf(row) ?? {})) cacheDelete(LEGACY_STATE_KEY);
    return;
  }
  if (cacheKeys(STATE_PREFIX).length > 0) return;
  try {
    const legacy = objectOf(readFileSync(tersioStateFile(), 'utf8'));
    if (!legacy) return;
    if (adoptLegacy(legacy)) rmSync(tersioStateFile(), { force: true });
  } catch {
    /* none yet */
  }
}

/** Every key's row; a damaged row reads absent. */
function current(): TersioState {
  splitLegacy();
  const state: Record<string, unknown> = {};
  for (const name of cacheKeys(STATE_PREFIX)) {
    const text = cacheGet(name);
    if (text === null) continue;
    try {
      state[name.slice(STATE_PREFIX.length)] = JSON.parse(text);
    } catch {
      /* a damaged row reads absent */
    }
  }
  return state as TersioState;
}

let migrated = false;

/** Fold the old loose files into the state row once, and delete the two with no reader left. */
function migrateLegacy(): void {
  if (migrated) return;
  const home = tersioHome();
  const pick = <T>(name: string, parse: (raw: string) => T | null): T | null =>
    takeLegacy(path.join(home, name), parse);
  const updateCheck = pick('update-check.json', (raw) => {
    const parsed = JSON.parse(raw) as TersioState['updateCheck'] | null;
    return parsed ?? null;
  });
  const rtkEligible = pick('rtk-eligible.json', (raw) => {
    const parsed = JSON.parse(raw) as TersioState['rtkEligible'] | null;
    return parsed ?? null;
  });
  const diag = pick('diag.json', (raw) => JSON.parse(raw) as unknown);
  const patch: Partial<TersioState> = {};
  if (updateCheck) patch.updateCheck = updateCheck;
  if (rtkEligible) patch.rtkEligible = rtkEligible;
  if (diag) patch.diag = diag;
  // Orphaned: no writer and no reader remain in this build.
  for (const dead of ['agents.json', 'prices-modelsdev.json']) rmSync(path.join(home, dead), { force: true });
  // The reset watermark lives in usage.db's meta table; the file goes once its timestamp is there.
  const resetFile = path.join(home, 'reset.json');
  // A watermark that could not be stored keeps its file and the next read retries, so a locked store never drops it for the whole process.
  let resetMoved = true;
  try {
    const ts = (JSON.parse(readFileSync(resetFile, 'utf8')) as { ts?: unknown } | null)?.ts;
    if (moveReset(ts)) rmSync(resetFile, { force: true });
    else resetMoved = false;
  } catch {
    rmSync(resetFile, { force: true });
  }
  if (Object.keys(patch).length > 0) patchState(patch);
  migrated = resetMoved;
}

export function readState(): TersioState {
  migrateLegacy();
  return current();
}

/** Writes only the keys the patch names, so a concurrent patch of another key survives. False when a key was not stored. */
export function patchState(patch: Partial<TersioState>): boolean {
  try {
    splitLegacy();
    return putKeys(patch);
  } catch {
    /* state is best-effort; never break the caller */
    return false;
  }
}

/** The old per-key file, read once and then removed, so a stale copy never wins later. */
export function takeLegacy<T>(file: string, parse: (raw: string) => T | null): T | null {
  try {
    const value = parse(readFileSync(file, 'utf8'));
    if (value !== null) rmSync(file, { force: true });
    return value;
  } catch {
    return null;
  }
}
