// The machine caches live in the ledger, and the loose files an older build wrote move in on first read.
// Each case imports the module dynamically on purpose: the pricing and cache modules read the data home at
// call time and memoize their last answer, so a static import would freeze the first test's directory.
import { expect, test, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function withHome<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tersio-cache-'));
  const prevHome = process.env.TERSIO_HOME;
  const prevFile = process.env.TERSIO_PRICES_FILE;
  const prevOverride = process.env.TERSIO_PRICES_OVERRIDE_FILE;
  process.env.TERSIO_HOME = dir;
  delete process.env.TERSIO_PRICES_FILE;
  delete process.env.TERSIO_PRICES_OVERRIDE_FILE;
  try {
    return await run(dir);
  } finally {
    if (prevHome === undefined) delete process.env.TERSIO_HOME;
    else process.env.TERSIO_HOME = prevHome;
    if (prevFile !== undefined) process.env.TERSIO_PRICES_FILE = prevFile;
    if (prevOverride !== undefined) process.env.TERSIO_PRICES_OVERRIDE_FILE = prevOverride;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the cache store round-trips a value and lists it by prefix', async () => {
  await withHome(async () => {
    const store = await import('../../extensions/shared/cache-store.ts');
    expect(store.cacheGet('k1')).toBe(null);
    expect(store.cachePut('k1', 'line one\nline two\ttab')).toBe(true);
    expect(store.cacheGet('k1')).toBe('line one\nline two\ttab');
    expect(store.cacheKeys('k')).toEqual(['k1']);
    expect(store.cacheStamp('k1')).toBeGreaterThan(0);
    store.cacheDelete('k1');
    expect(store.cacheGet('k1')).toBe(null);
    expect(store.cacheKeys('k')).toEqual([]);
  });
});

test('a loose prices cache moves into the ledger and the file goes', async () => {
  await withHome(async (dir) => {
    const file = path.join(dir, 'prices.json');
    writeFileSync(
      file,
      JSON.stringify({ fetchedAt: Date.now(), exact: { 'cache-move-model': [1, 2, 0.5, 1] } }),
      'utf8',
    );
    const pricing = await import('../../extensions/shared/pricing.ts');
    const hit = pricing.priceFor('cache-move-model');
    expect(hit.known).toBe(true);
    expect(hit.price.input).toBe(1);
    expect(existsSync(file)).toBe(false);
    // The ledger answers on its own once the file is gone.
    expect(pricing.loadLivePrices()?.exact['cache-move-model']?.[0]).toBe(1);
  });
});

test('legacy price overrides move into the settings store', async () => {
  await withHome(async (dir) => {
    const legacy = path.join(dir, 'prices.local.json');
    writeFileSync(
      legacy,
      JSON.stringify({ 'legacy-override-model': { input: 7, output: 8, cacheRead: 0.7, cacheWrite: 7 } }),
      'utf8',
    );
    const pricing = await import('../../extensions/shared/pricing.ts');
    const hit = pricing.priceFor('legacy-override-model');
    expect(hit.price.input).toBe(7);
    expect(hit.tier).toBe('override');
    expect(existsSync(legacy)).toBe(false);
    // The block is stored where an operator now edits prices: the settings file.
    const settings = JSON.parse(readFileSync(path.join(dir, 'settings.json'), 'utf8')) as {
      prices?: Record<string, unknown>;
    };
    expect(Object.keys(settings.prices ?? {})).toContain('legacy-override-model');
  });
});
// A reset timestamp the old state held is the watermark the usage views read today.
test('a legacy reset timestamp moves into the usage store instead of being dropped', async () => {
  await withHome(async (dir) => {
    const store = await import('../../extensions/shared/cache-store.ts');
    const state = await import('../../extensions/shared/state.ts');
    const { sqliteRead } = await import('../../extensions/shared/sqlite.ts');
    store.cachePut('state', JSON.stringify({ updateSkip: '1.0.0', reset: 1_700_000_000_000 }));
    // A watermark already in the store stays when it is later.
    state.readState();
    expect(sqliteRead(path.join(dir, 'usage.db'), "SELECT v FROM meta WHERE k = 'reset_at';").trim()).toBe(
      '1700000000000',
    );
    store.cachePut('state', JSON.stringify({ reset: 5 }));
    state.readState();
    expect(sqliteRead(path.join(dir, 'usage.db'), "SELECT v FROM meta WHERE k = 'reset_at';").trim()).toBe(
      '1700000000000',
    );
  });
});

// The legacy copy is the only one until every key is stored, and a row a later writer made is newer than it.
test('the legacy state row survives a failed split and never overwrites a newer key', async () => {
  await withHome(async () => {
    const store = await import('../../extensions/shared/cache-store.ts');
    const state = await import('../../extensions/shared/state.ts');
    store.cachePut('state', JSON.stringify({ updateSkip: '1.0.0', diag: 'old' }));
    store.cachePut('state.diag', JSON.stringify('new'));
    state.readState();
    expect(store.cacheGet('state'), 'split done: legacy row removed').toBe(null);
    expect(state.readState()).toEqual({ updateSkip: '1.0.0', diag: 'new' });
  });
  await withHome(async (dir) => {
    const store = await import('../../extensions/shared/cache-store.ts');
    const state = await import('../../extensions/shared/state.ts');
    // A directory where the store belongs: every write fails, so the legacy copy has to stay.
    mkdirSync(path.join(dir, 'usage.db'));
    store.cachePut('state', JSON.stringify({ updateSkip: '1.0.0' }));
    state.readState();
    expect(store.cacheGet('state')).toBe(JSON.stringify({ updateSkip: '1.0.0' }));
  });
});
// One JSON row held every state key, so two processes patching different keys overwrote each other's write.
test('the single state row an older build wrote splits into one row per key', async () => {
  await withHome(async () => {
    const store = await import('../../extensions/shared/cache-store.ts');
    const state = await import('../../extensions/shared/state.ts');
    store.cachePut('state', JSON.stringify({ updateSkip: '9.9.9', diag: { ok: true }, reset: 5 }));
    state.patchState({ updateSnoozeUntil: 7 });
    expect(store.cacheGet('state')).toBe(null);
    expect(store.cacheKeys('state.').toSorted()).toEqual(['state.diag', 'state.updateSkip', 'state.updateSnoozeUntil']);
    expect(state.readState()).toEqual({ updateSkip: '9.9.9', diag: { ok: true }, updateSnoozeUntil: 7 });
  });
});
// A redirected usage store (TERSIO_USAGE_DB) is where the usage views read the watermark; cache rows and state stay in the default file.
test('a redirected usage store receives the legacy reset watermark, the state stays put', async () => {
  await withHome(async (dir) => {
    vi.resetModules();
    const redirected = path.join(dir, 'elsewhere', 'redirected.db');
    vi.stubEnv('TERSIO_USAGE_DB', redirected);
    try {
      writeFileSync(path.join(dir, 'reset.json'), JSON.stringify({ ts: 1_700_000_000_000 }), 'utf8');
      const store = await import('../../extensions/shared/cache-store.ts');
      const state = await import('../../extensions/shared/state.ts');
      const { sqliteRead } = await import('../../extensions/shared/sqlite.ts');
      expect(store.usageLedgerFile()).toBe(redirected);
      expect(store.dbFile()).toBe(path.join(dir, 'usage.db'));
      state.readState();
      expect(sqliteRead(redirected, "SELECT v FROM meta WHERE k = 'reset_at';").trim()).toBe('1700000000000');
      expect(existsSync(path.join(dir, 'reset.json'))).toBe(false);
      store.cachePut('state.kept', 'v');
      expect(sqliteRead(path.join(dir, 'usage.db'), "SELECT count(*) FROM cache WHERE key = 'state.kept';").trim()).toBe('1');
      expect(sqliteRead(redirected, "SELECT name FROM sqlite_master WHERE name = 'cache';").trim(), 'the redirect holds no cache table').toBe('');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
// A locked or unwritable store must not turn the one-time migration into a permanent loss for this process.
test('a reset watermark that could not be stored is retried on the next read', async () => {
  await withHome(async (dir) => {
    vi.resetModules();
    const resetFile = path.join(dir, 'reset.json');
    writeFileSync(resetFile, JSON.stringify({ ts: 1_700_000_000_000 }), 'utf8');
    const db = path.join(dir, 'usage.db');
    // A directory where the store belongs: every write fails.
    mkdirSync(db);
    const state = await import('../../extensions/shared/state.ts');
    const { sqliteRead } = await import('../../extensions/shared/sqlite.ts');
    state.readState();
    expect(existsSync(resetFile), 'the file stays while the watermark is unstored').toBe(true);
    rmSync(db, { recursive: true, force: true });
    state.readState();
    expect(sqliteRead(db, "SELECT v FROM meta WHERE k = 'reset_at';").trim()).toBe('1700000000000');
    expect(existsSync(resetFile)).toBe(false);
  });
});
