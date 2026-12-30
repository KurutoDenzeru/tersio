// Property tests for the invariant classes behind the fixed-bug history. Each generator is seeded, so a
// failure names a reproducible case instead of a one-off machine state.
import { afterEach, expect, test, vi } from 'vitest';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { errorSignature, foldTraces, readAgentStats, rootSessionFile } from '../../extensions/shared/agent-stats.ts';
import type { AgentTraceRow } from '../../extensions/shared/agent-types.ts';
import { cacheDelete, cacheGet, cacheKeys, cachePut } from '../../extensions/shared/cache-store.ts';
import { sameProxyEndpoint, stripJsonComments } from '../../extensions/shared/tokenfold-routing.ts';
import { spliceNestedKey, spliceTopLevelKey } from '../../extensions/shared/jsonc-edit.ts';
import { priceFor, priceResolver, savePricesOverride } from '../../extensions/shared/pricing.ts';
import { readPluginSettings, tersioSettingsFile, updateSettings } from '../../extensions/shared/plugin-settings.ts';
import { createDataBackup, listDataBackups, restoreDataBackup } from '../../extensions/shared/snapshots.ts';
import { sqliteEngine } from '../../extensions/shared/sqlite.ts';
import { convertUsd, formatCurrency, FX_SNAPSHOT_RATES, CURRENCY_CODES } from '../../cli/currency.ts';
import { normalizeRtkVersion, withFileLock, writeTextAtomic } from '../../extensions/shared/utils.ts';
import { newerThan } from '../../cli/update.ts';
import { shareOf } from '../../dashboard/app/src/lib/format.ts';
import { hasSqlite, withHome } from '../helpers/env.ts';
import { sessionPath, writeUsageStore } from '../helpers/omp-fixture.ts';

afterEach(() => vi.unstubAllEnvs());

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick<T>(rng: () => number, values: readonly T[]): T {
  return values[randInt(rng, 0, values.length - 1)]!;
}

function randomText(rng: () => number, alphabet: string, maxLength: number): string {
  const length = randInt(rng, 0, maxLength);
  let out = '';
  for (let i = 0; i < length; i += 1) out += alphabet[randInt(rng, 0, alphabet.length - 1)];
  return out;
}

function sum<T>(rows: readonly T[], value: (row: T) => number): number {
  return rows.reduce((total, row) => total + value(row), 0);
}

test('cache round-trips arbitrary text and cacheKeys uses literal prefixes', () => {
  withHome(() => {
    const rng = makeRng(7);
    const alphabet = "ab%_-'\"\\\n\t ";
    for (let i = 0; i < 12; i += 1) {
      const key = `p${i}-${randomText(rng, alphabet, 8)}`;
      const value = randomText(rng, `${alphabet}\0`, 40);
      expect(cachePut(key, value)).toBe(true);
      expect(cacheGet(key)).toBe(value);
    }
    expect(cachePut('a%b', 'percent')).toBe(true);
    expect(cachePut('axb', 'x')).toBe(true);
    expect(cachePut('a_b', 'under')).toBe(true);
    expect(cachePut('acb', 'c')).toBe(true);
    expect(cacheKeys('a%')).toEqual(['a%b']);
    expect(cacheKeys('a_')).toEqual(['a_b']);
    cacheDelete('a%b');
    expect(cacheGet('a%b')).toBeNull();
  });
});

test('JSONC edits preserve comments, layout, and untouched values', () => {
  for (let seed = 1; seed <= 20; seed += 1) {
    const rng = makeRng(seed);
    const a = randInt(rng, -1000, 1000);
    const replacement = {
      y: randomText(rng, 'abc xyz"\\\n', 12),
      n: randInt(rng, 0, 100),
    };
    const top = `{\n  // top ${seed}\n  "a": ${a},\n  "mcp": { "x": true } // keep mcp\n}\n`;
    const replaced = spliceTopLevelKey(top, 'mcp', replacement);
    expect(replaced).not.toBeNull();
    expect(JSON.parse(stripJsonComments(replaced!))).toEqual({ a, mcp: replacement });
    expect(replaced).toContain(`// top ${seed}`);
    expect(replaced).toContain('// keep mcp');

    const inserted = spliceTopLevelKey(top, `k${seed}`, replacement);
    expect(inserted).not.toBeNull();
    expect(JSON.parse(stripJsonComments(inserted!))).toEqual({
      a,
      [`k${seed}`]: replacement,
      mcp: { x: true },
    });
    expect(inserted).toContain(`// top ${seed}`);

    const nestedText = `{\n  "mcp": {\n    // inner ${seed}\n    "x": 1,\n    "keep": ${JSON.stringify(a)}\n  }\n}\n`;
    const nested = spliceNestedKey(nestedText, 'mcp', 'x', replacement.n);
    expect(nested).not.toBeNull();
    expect(JSON.parse(stripJsonComments(nested!))).toEqual({ mcp: { x: replacement.n, keep: a } });
    expect(nested).toContain(`// inner ${seed}`);
    expect(nested).toContain('\n  }');
  }
});

test('foldTraces is idempotent and preserves totals while dropping DSH rows', () => {
  const rng = makeRng(19);
  const rows: AgentTraceRow[] = [];
  for (let s = 0; s < 6; s += 1) {
    const project = `proj-${s % 3}`;
    const root = `/tmp/.omp/agent/sessions/${project}/root-${s}.jsonl`;
    rows.push({
      sessionFile: root,
      project,
      cwd: '',
      title: null,
      requests: randInt(rng, 0, 50),
      tokens: randInt(rng, 0, 5000),
      costUsd: randInt(rng, 0, 8) / 4,
      unpriced: randInt(rng, 0, 2),
      models: [pick(rng, ['m-a', 'm-b', 'm-c'])],
      toolCalls: randInt(rng, 0, 10),
      subagents: 0,
      firstTs: randInt(rng, 1, 100),
      lastTs: randInt(rng, 101, 200),
    });
    for (let c = 0; c < randInt(rng, 0, 2); c += 1) {
      rows.push({
        ...rows[rows.length - 1]!,
        sessionFile: `/tmp/.omp/agent/sessions/${project}/root-${s}/child-${c}.jsonl`,
        requests: randInt(rng, 0, 20),
        tokens: randInt(rng, 0, 1000),
        costUsd: randInt(rng, 0, 4) / 4,
        unpriced: randInt(rng, 0, 1),
        models: [pick(rng, ['m-a', 'm-b', 'm-c'])],
        firstTs: randInt(rng, 1, 100),
        lastTs: randInt(rng, 101, 200),
      });
    }
  }
  rows.push({
    sessionFile: '/tmp/.dsh/sessions/ws/session-1/session.v4.jsonl.zstd',
    project: 'dsh',
    cwd: '',
    title: null,
    requests: 99,
    tokens: 99,
    costUsd: 1,
    unpriced: 0,
    models: ['dsh'],
    toolCalls: 0,
    subagents: 0,
    firstTs: 1,
    lastTs: 2,
  });
  for (const row of rows) expect(rootSessionFile(rootSessionFile(row.sessionFile))).toBe(rootSessionFile(row.sessionFile));

  const folded = foldTraces(rows);
  expect(folded.some((row) => row.sessionFile.includes('/.dsh/'))).toBe(false);
  expect(foldTraces(folded)).toEqual(folded);
  const visible = rows.filter((row) => !row.sessionFile.includes('/.dsh/'));
  expect(sum(folded, (row) => row.requests)).toBe(sum(visible, (row) => row.requests));
  expect(sum(folded, (row) => row.tokens)).toBe(sum(visible, (row) => row.tokens));
  expect(sum(folded, (row) => row.costUsd)).toBeCloseTo(sum(visible, (row) => row.costUsd), 9);
  expect(sum(folded, (row) => row.subagents)).toBe(visible.length - new Set(visible.map((row) => rootSessionFile(row.sessionFile))).size);
});

test('errorSignature is idempotent, bounded, and keeps HTTP status codes', () => {
  const rng = makeRng(29);
  const messages = [
    '429 Too Many Requests retry-after-ms=1234 req_abcdef123456',
    '500 failed id 550e8400-e29b-41d4-a716-446655440000',
    '503 '.repeat(100),
    '   ',
    null,
  ];
  for (let i = 0; i < 100; i += 1) {
    messages.push(
      `${randomText(rng, 'abc XYZ\t\n', 60)} ${pick(rng, ['401', '429', '500', '1234', 'req_abcdef123456', '550e8400-e29b-41d4-a716-446655440000'])}`,
    );
  }
  for (const message of messages) {
    const once = errorSignature(message);
    expect(errorSignature(once)).toBe(once);
    expect(once.length).toBeLessThanOrEqual(180);
  }
  expect(errorSignature('429 Too Many Requests retry-after-ms=1234')).toContain('429');
  expect(errorSignature(null)).toBe('Unknown error');
});

test('priceResolver agrees with priceFor and honors override precedence', () => {
  withHome((home) => {
    const rng = makeRng(37);
    const models = Array.from({ length: 5 }, (_, i) => `m-${i}-${randomText(rng, 'abc', 4)}`);
    const exact: Record<string, [number, number, number, number]> = {};
    for (const model of models) {
      exact[model] = [randInt(rng, 0, 20), randInt(rng, 0, 20), randInt(rng, 0, 5), randInt(rng, 0, 5)];
    }
    const liveFile = path.join(home, 'prices.json');
    writeFileSync(liveFile, JSON.stringify({ fetchedAt: Date.now(), exact }));
    const overrideFile = path.join(home, 'overrides.json');
    writeFileSync(
      overrideFile,
      JSON.stringify({
        [models[0]!]: { input: 99, output: 98, cacheRead: 1, cacheWrite: 2 },
        '*tail': { input: 7, output: 8, cacheRead: 1, cacheWrite: 2 },
      }),
    );
    vi.stubEnv('TERSIO_PRICES_FILE', liveFile);
    vi.stubEnv('TERSIO_PRICES_OVERRIDE_FILE', overrideFile);
    const resolve = priceResolver();
    for (const model of [...models, `gateway/${models[1]}`, 'unknown-model', 'x/tail']) {
      expect(resolve(model)).toEqual(priceFor(model));
      for (const n of Object.values(resolve(model).price)) expect(Number.isFinite(n) && n >= 0).toBe(true);
    }
    expect(resolve(models[0]!).tier).toBe('override');
    expect(resolve(`gateway/${models[1]}`).known).toBe(true);
    expect(resolve('unknown-model').known).toBe(false);
    expect(resolve('x/tail').tier).toBe('override');
  });
});

test('updateSettings preserves unrelated keys and refuses malformed JSON', () => {
  withHome(() => {
    const rng = makeRng(41);
    const file = tersioSettingsFile();
    mkdirSync(path.dirname(file), { recursive: true });
    const original = {
      keep: randomText(rng, 'abc', 12),
      nested: { a: randInt(rng, 0, 9) },
      hosts: { omp: { rtkDefault: true } },
    };
    writeFileSync(file, JSON.stringify(original, null, 2));
    const key = `k${randInt(rng, 0, 99)}`;
    const value = { random: randomText(rng, 'ab"\\\n', 8), n: randInt(rng, 0, 50) };
    updateSettings((stored) => ({ ...stored, [key]: value }));
    const after = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(after).toMatchObject(original);
    expect(after[key]).toEqual(value);
    expect(readPluginSettings()).toMatchObject(after);

    const malformed = '{ "keep": 1, ';
    writeFileSync(file, malformed);
    expect(() => updateSettings((stored) => ({ ...stored, x: 1 }))).toThrow(/not a JSON object/);
    expect(readFileSync(file, 'utf8')).toBe(malformed);
  });
});

test('savePricesOverride refuses malformed settings and preserves other keys', () => {
  withHome(() => {
    const file = tersioSettingsFile();
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ keep: 1 }));
    expect(savePricesOverride({ m: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1 } })).toBe(true);
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(saved.keep).toBe(1);
    expect(saved.prices).toEqual({ m: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1 } });
    writeFileSync(file, '{ bad');
    expect(savePricesOverride({ m: {} })).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('{ bad');
  });
});

test('writeTextAtomic and withFileLock leave no debris', () => {
  withHome((home) => {
    const file = path.join(home, 'file.txt');
    writeFileSync(file, 'old', { mode: 0o600 });
    const beforeMode = statSync(file).mode & 0o777;
    writeTextAtomic(file, 'new');
    expect(readFileSync(file, 'utf8')).toBe('new');
    // Windows derives mode from the read-only bit, so only POSIX preserves the exact mode bits.
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(beforeMode);
    expect(readdirSync(home).filter((name) => name.endsWith('.tmp') || name.endsWith('.lock'))).toEqual([]);
    expect(withFileLock(file, () => 42)).toBe(42);
    expect(existsSync(`${file}.lock`)).toBe(false);
    writeFileSync(`${file}.lock`, '999999\n');
    utimesSync(`${file}.lock`, new Date(Date.now() - 20_000), new Date(Date.now() - 20_000));
    expect(withFileLock(file, () => 7)).toBe(7);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });
});

test.skipIf(!hasSqlite())('agent stats aggregates reconcile across every breakdown', () => {
  for (let seed = 1; seed <= 3; seed += 1) {
    withHome((home) => {
      const rng = makeRng(seed);
      const projects = ['p-a', 'p-b', 'p-c'];
      const models = ['commandcode/m1', 'magpie/m2', 'xai-oauth/m3', 'm4'];
      const agents = ['main', 'subagent', 'advisor'];
      const sessions = Array.from({ length: 6 }, (_, i) => sessionPath(home, pick(rng, projects), `s${i}.jsonl`));
      const messages = Array.from({ length: 40 }, (_, i) => {
        const tools = Array.from({ length: randInt(rng, 0, 3) }, () => pick(rng, ['read', 'bash', 'edit']));
        const failed = rng() < 0.1;
        return {
          session: pick(rng, sessions),
          entry: `e${i}`,
          model: pick(rng, models),
          gateway: pick(rng, [undefined, 'commandcode', 'magpie']),
          ts: Date.UTC(2026, 0, 1) + randInt(rng, 0, 48) * 3_600_000,
          stop: failed ? 'error' : 'stop',
          error: failed ? `failed 429 req_${randomText(rng, 'abc123', 8)}` : null,
          duration: randInt(rng, 0, 2000),
          ttft: randInt(rng, 0, 500),
          input: randInt(rng, 0, 1000),
          output: randInt(rng, 0, 500),
          cacheRead: randInt(rng, 0, 200),
          cacheWrite: randInt(rng, 0, 100),
          cost: randInt(rng, 0, 100) / 100,
          agentType: pick(rng, agents),
          tools,
        };
      });
      const db = writeUsageStore(path.join(home, 'usage.db'), { messages });
      vi.stubEnv('TERSIO_AGENT_STATS_DB', db);
      vi.stubEnv('TERSIO_AGENT_SESSIONS_DB', path.join(home, 'no-agent.db'));
      vi.stubEnv('TERSIO_RTK_DB', path.join(home, 'no-rtk.db'));
      vi.stubEnv('TERSIO_PRICES_FILE', path.join(home, 'no-prices.json'));
      vi.stubEnv('TERSIO_PRICES_OVERRIDE_FILE', path.join(home, 'no-overrides.json'));
      // Keep the probe away from a developer's rtk binary; the CLI fallback still needs PATH for sqlite3.
      if (sqliteEngine() !== 'cli') {
        const bin = path.join(home, 'empty-bin');
        mkdirSync(bin, { recursive: true });
        vi.stubEnv('PATH', bin);
      }

      const stats = readAgentStats('all', 'all');
      expect(stats.overall.requests).toBe(messages.length);
      for (const rows of [stats.byModel, stats.byProvider, stats.byProject]) {
        expect(sum(rows, (row) => row.requests)).toBe(stats.overall.requests);
        expect(sum(rows, (row) => row.total)).toBe(stats.overall.total);
      }
      expect(sum(stats.byAgentType, (row) => row.requests)).toBe(stats.overall.requests);
      expect(sum(stats.byAgentType, (row) => row.total)).toBe(stats.overall.total);
      expect(sum(stats.series, (row) => row.requests)).toBe(stats.overall.requests);
      expect(sum(stats.series, (row) => row.tokens)).toBe(stats.overall.total);
      expect(sum(stats.hourOfDay, (row) => row.requests)).toBe(stats.overall.requests);
      expect(sum(stats.hourOfDay, (row) => row.tokens)).toBe(stats.overall.total);
      expect(sum(stats.seriesByProvider.flatMap((series) => series.points), (row) => row.requests)).toBe(
        stats.overall.requests,
      );
      expect(sum(stats.modelSeries.flatMap((series) => series.points), (row) => row.requests)).toBe(
        stats.overall.requests,
      );
      expect(sum(stats.modelPerformance.flatMap((series) => series.points), (row) => row.requests)).toBe(
        stats.overall.requests,
      );
      expect(sum(stats.providerHourly, (row) => row.requests)).toBe(stats.overall.requests);
      expect(sum(stats.traces, (row) => row.requests)).toBe(stats.overall.requests);
      expect(sum(stats.traces, (row) => row.tokens)).toBe(stats.overall.total);
      expect(sum(stats.tools, (row) => row.calls)).toBe(sum(messages, (row) => row.tools.length));
      expect(sum(stats.toolSeries, (row) => row.calls)).toBe(sum(stats.tools, (row) => row.calls));
      expect(sum(stats.toolsByModel, (row) => row.calls)).toBeLessThanOrEqual(sum(stats.tools, (row) => row.calls));
      expect(stats.errors.length).toBe(messages.filter((row) => row.stop === 'error').length);
      expect(sum(stats.errorGroups, (group) => group.count)).toBe(stats.errors.length);
      expect(stats.overall.costUsd).toBeCloseTo(sum(stats.byModel, (row) => row.costUsd), 9);
      for (const bucket of stats.series) expect(bucket.ts % stats.bucketMs).toBe(0);
    });
  }
});

test.skipIf(!hasSqlite())('snapshot round-trip preserves arbitrary file bytes', () => {
  withHome((home) => {
    const rng = makeRng(43);
    for (let i = 0; i < 2; i += 1) {
      const payload = Buffer.from(Array.from({ length: 128 }, () => randInt(rng, 0, 255)));
      const usage = path.join(home, `usage-${i}.db`);
      writeFileSync(usage, payload);
      const settingsFile = path.join(home, '.tersio', 'settings.json');
      mkdirSync(path.dirname(settingsFile), { recursive: true });
      const settings = JSON.stringify({ marker: `m${i}`, random: randomText(rng, 'abc', 10) });
      writeFileSync(settingsFile, settings);
      vi.stubEnv('TERSIO_USAGE_DB', usage);
      vi.stubEnv('TERSIO_AGENT_STATS_DB', usage);
      vi.stubEnv('TERSIO_RTK_DB', path.join(home, `rtk-${i}.db`));
      vi.stubEnv('TERSIO_AGENT_SESSIONS_DB', path.join(home, 'no-agent.db'));
      const backup = createDataBackup();
      expect(backup.members.some((member) => member.name === path.basename(usage))).toBe(true);
      expect(listDataBackups().some((entry) => entry.name === backup.name)).toBe(true);
      const changed = Buffer.from(payload);
      changed[0] = (changed[0]! + 1) & 0xff;
      writeFileSync(usage, changed);
      writeFileSync(settingsFile, '{"changed":true}');
      expect(restoreDataBackup(backup.name)).toBe(true);
      expect(readFileSync(usage).equals(payload)).toBe(true);
      expect(readFileSync(settingsFile, 'utf8')).toBe(settings);
    }
  });
});

test('shareOf sums a partition of any positive total, including sub-dollar totals', () => {
  const rng = makeRng(67);
  for (let i = 0; i < 100; i += 1) {
    const total = 10 ** (randInt(rng, -6, 4) + rng());
    const weights = [randInt(rng, 1, 100), randInt(rng, 1, 100), randInt(rng, 1, 100)];
    const weightTotal = weights.reduce((a, b) => a + b, 0);
    const parts = weights.map((w) => (w / weightTotal) * total);
    const shares = parts.map((part) => shareOf(part, total));
    expect(shares.every((share) => share >= 0 && share <= 1)).toBe(true);
    expect(sum(shares, (share) => share)).toBeCloseTo(1, 9);
    expect(shareOf(total, total)).toBe(1);
  }
  expect(shareOf(1, 0)).toBe(0);
  expect(shareOf(1, -1)).toBe(0);
});

test('currency conversion and formatting stay finite and non-negative', () => {
  const rng = makeRng(47);
  for (const currency of CURRENCY_CODES) {
    for (let i = 0; i < 10; i += 1) {
      const usd = i === 0 ? 0 : 10 ** (randInt(rng, -6, 8) + rng());
      const converted = convertUsd(usd, currency);
      expect(converted).toBeCloseTo(usd * FX_SNAPSHOT_RATES[currency], 9);
      expect(Number.isFinite(converted) && converted >= 0).toBe(true);
      expect(formatCurrency(usd, currency)).not.toBe('');
    }
  }
});

test('sameProxyEndpoint is reflexive, symmetric, and loopback-aware', () => {
  const rng = makeRng(53);
  const hosts = ['localhost', '127.0.0.1', '[::1]', 'example.test'];
  for (let i = 0; i < 50; i += 1) {
    const protocol = pick(rng, ['http:', 'https:']);
    const host = pick(rng, hosts);
    const port = randInt(rng, 1, 9000);
    const url = `${protocol}//${host}:${port}/v1`;
    expect(sameProxyEndpoint(url, url)).toBe(true);
    const other = `${protocol}//${pick(rng, hosts)}:${port}/other`;
    expect(sameProxyEndpoint(url, other)).toBe(sameProxyEndpoint(other, url));
    expect(sameProxyEndpoint(url, `${protocol}//${host}:${port + 1}/v1`)).toBe(false);
  }
  expect(sameProxyEndpoint('http://127.0.0.1:8787/v1', 'http://localhost:8787/other')).toBe(true);
  expect(sameProxyEndpoint('not a url', 'http://localhost:8787')).toBe(false);
});

test('newerThan is a strict numeric order on versions', () => {
  const rng = makeRng(61);
  const version = (): string => {
    const major = randInt(rng, 0, 3);
    const minor = randInt(rng, 0, 12);
    const patch = randInt(rng, 0, 30);
    return `${rng() < 0.25 ? 'v' : ''}${major}.${minor}.${patch}`;
  };
  const compare = (a: string, b: string): number => Number(newerThan(a, b)) - Number(newerThan(b, a));
  for (let i = 0; i < 100; i += 1) {
    const a = version();
    const b = version();
    const c = version();
    expect(newerThan(a, b) && newerThan(b, a)).toBe(false);
    expect(compare(a, b)).toBe(-compare(b, a));
    if (newerThan(a, b) && newerThan(b, c)) expect(newerThan(a, c)).toBe(true);
  }
  expect(newerThan('1.2.10', '1.2.9')).toBe(true);
  expect(newerThan('v1.10.0', '1.9.99')).toBe(true);
  expect(newerThan('1.2.3', 'v1.2.3')).toBe(false);
});

test('normalizeRtkVersion is idempotent and strips the documented prefixes', () => {
  const rng = makeRng(59);
  for (let i = 0; i < 30; i += 1) {
    const version = `${randInt(rng, 0, 9)}.${randInt(rng, 0, 20)}.${randInt(rng, 0, 99)}`;
    const variants = [version, `v${version}`, `V${version}`, `rtk ${version}`, `rtk v${version}`, `RTK v${version}`];
    for (const variant of variants) expect(normalizeRtkVersion(variant)).toBe(version);
    expect(normalizeRtkVersion(normalizeRtkVersion(`rtk v${version}`))).toBe(version);
  }
});
