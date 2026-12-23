import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readAgentStats } from '../../extensions/shared/agent-stats.ts';
import { sqliteExec } from '../../extensions/shared/sqlite.ts';
import { hasSqlite } from '../helpers/env.ts';
import { sessionPath, writeQuotaDb, writeUsageStore } from '../helpers/omp-fixture.ts';

const HOUR = 3_600_000;
const MINUTE = 60_000;

let dir = '';
let previous: { stats?: string; sessions?: string };

describe.skipIf(!hasSqlite())('agent stats provider quota', () => {
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'tersio-agent-stats-'));
    previous = {
      stats: process.env.TERSIO_AGENT_STATS_DB,
      sessions: process.env.TERSIO_AGENT_SESSIONS_DB,
    };
    process.env.TERSIO_AGENT_STATS_DB = path.join(dir, 'usage.db');
    process.env.TERSIO_AGENT_SESSIONS_DB = path.join(dir, 'agent.db');
  });

  afterEach(() => {
    for (const [key, value] of Object.entries({
      TERSIO_AGENT_STATS_DB: previous.stats,
      TERSIO_AGENT_SESSIONS_DB: previous.sessions,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  test('quota estimates use only OMP-host provider tokens', () => {
    const now = Date.now();
    const statsDb = path.join(dir, 'usage.db');
    const session = sessionPath(dir, '-project', 'session.jsonl');
    writeUsageStore(statsDb, {
      messages: [
        {
          session,
          entry: 'omp-call',
          model: 'openai-codex/model',
          gateway: 'openai-codex',
          ts: now - 30 * MINUTE,
          input: 80,
          output: 20,
        },
        {
          session,
          entry: 'other-host-call',
          model: 'openai-codex/model',
          gateway: 'openai-codex',
          ts: now - 30 * MINUTE,
          input: 800,
          output: 200,
        },
      ],
    });
    sqliteExec(statsDb, "UPDATE messages SET h = 'pi' WHERE id = 'other-host-call';");
    writeQuotaDb(path.join(dir, 'agent.db'), [
      {
        ts: now - 2 * HOUR,
        provider: 'openai-codex',
        accountKey: 'account-a',
        limitId: 'primary',
        label: 'Monthly',
        usedFraction: 0.1,
      },
      {
        ts: now - 30 * MINUTE,
        provider: 'openai-codex',
        accountKey: 'account-a',
        limitId: 'primary',
        label: 'Monthly',
        usedFraction: 0.6,
      },
    ]);

    const insight = readAgentStats('1h', 'providers', now).windowInsights[0];

    expect(insight.fractionConsumed).toBeCloseTo(0.5, 9);
    expect(insight.estTokensPerWindow).toBe(200);
  });

  test('cutoff delta uses the preceding sample without plotting it', () => {
    const now = Date.now();
    const session = sessionPath(dir, '-project', 'session.jsonl');
    writeUsageStore(path.join(dir, 'usage.db'), {
      messages: [
        {
          session,
          entry: 'omp-call',
          model: 'openai-codex/model',
          gateway: 'openai-codex',
          ts: now - 30 * MINUTE,
          input: 100,
        },
      ],
    });
    writeQuotaDb(path.join(dir, 'agent.db'), [
      {
        ts: now - 2 * HOUR,
        provider: 'openai-codex',
        accountKey: 'account-a',
        limitId: 'primary',
        label: 'Monthly',
        usedFraction: 0.2,
      },
      {
        ts: now - 30 * MINUTE,
        provider: 'openai-codex',
        accountKey: 'account-a',
        limitId: 'primary',
        label: 'Monthly',
        usedFraction: 0.6,
      },
    ]);

    const stats = readAgentStats('1h', 'providers', now);

    expect(stats.windowInsights[0].fractionConsumed).toBeCloseTo(0.4, 9);
    expect(stats.windowInsights[0].estTokensPerWindow).toBe(250);
    expect(stats.usageSeries[0].points.map((point) => point.usedFraction)).toEqual([0.6]);
  });

  test('consumer stats preserve reported cost without inventing a component split', () => {
    const now = Date.now();
    const session = sessionPath(dir, '-project', 'session.jsonl');
    writeUsageStore(path.join(dir, 'usage.db'), {
      messages: [
        {
          session,
          entry: 'priced-call',
          model: 'commandcode/priced-model',
          ts: now - 30 * MINUTE,
          input: 1_000,
          output: 500,
          cacheRead: 4_000,
          cost: 0.3,
        },
      ],
    });

    const stats = readAgentStats('all', 'costs', now);
    const mix = stats.overall.costMix;

    expect(stats.overall.costUsd).toBeCloseTo(0.3, 12);
    expect(mix).toEqual({
      input: null,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      total: 0.3,
    });
    expect(stats.byModel[0].costMix).toEqual(mix);
  });

  // Reset only wrote a watermark that no dashboard read honoured, so every page kept its totals after a reset.
  test('rows before the reset watermark stay out of every figure', () => {
    const now = Date.now();
    const session = sessionPath(dir, '-project', 'session.jsonl');
    const statsDb = writeUsageStore(path.join(dir, 'usage.db'), {
      messages: [
        { session, entry: 'before-reset', model: 'gpt-5', ts: now - 50 * MINUTE, input: 100 },
        { session, entry: 'after-reset', model: 'gpt-5', ts: now - 10 * MINUTE, input: 7 },
      ],
    });
    sqliteExec(statsDb, `INSERT INTO meta (k, v) VALUES ('reset_at', ${now - 30 * MINUTE});`);

    const stats = readAgentStats('1h', 'overview', now);

    expect(stats.overall.requests).toBe(1);
    expect(stats.overall.input).toBe(7);
    expect(stats.recent.map((row) => row.entryId)).toEqual(['after-reset']);
  });

  // A session's models and tool calls are session-wide, but the part from before a reset is hidden like every other row.
  test('a trace after the reset watermark lists only the models and tools used since', () => {
    const now = Date.now();
    const session = sessionPath(dir, '-project', 'session.jsonl');
    const statsDb = writeUsageStore(path.join(dir, 'usage.db'), {
      messages: [
        { session, entry: 'old', model: 'old-model', ts: now - 50 * MINUTE, input: 100, tools: ['read', 'shell'] },
        { session, entry: 'new', model: 'new-model', ts: now - 10 * MINUTE, input: 7, tools: ['read'] },
      ],
    });
    sqliteExec(statsDb, `INSERT INTO meta (k, v) VALUES ('reset_at', ${now - 30 * MINUTE});`);

    const [trace] = readAgentStats('1h', 'traces', now).traces;

    expect(trace.models).toEqual(['new-model']);
    expect(trace.toolCalls).toBe(1);
  });

  // Codex stores its error body as written; a newline in it split one request into two rows, the second with no host.
  test('a multi-line error note stays one request row', () => {
    const now = Date.now();
    writeUsageStore(path.join(dir, 'usage.db'), {
      messages: [
        {
          session: sessionPath(dir, '-project', 'session.jsonl'),
          entry: 'failed-call',
          model: 'gpt-5',
          ts: now - 30 * MINUTE,
          input: 10,
          stop: 'error',
          error: 'unexpected status 400: {\n\t"error": 1}',
        },
      ],
    });

    const stats = readAgentStats('1h', 'errors', now);

    expect(stats.errors.map((row) => [row.entryId, row.errorMessage])).toEqual([
      ['failed-call', 'unexpected status 400: {  "error": 1}'],
    ]);
  });
});
