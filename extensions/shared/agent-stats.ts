// Read-only aggregate over the usage store; missing SQLite, table, or metric reads as zeros.
import fs from 'node:fs';
import path from 'node:path';
import { sqliteRead, sqliteReadSession } from './sqlite.ts';
import { COL, FILE_PROJECTS_CTE, folderExpr, folderOnFiles, SOURCE } from './agent-sql.ts';
import type {
  AgentBucket,
  AgentCostMix,
  AgentErrorGroup,
  AgentErrorModelRow,
  AgentTokenfold,
  AgentModelPerformancePoint,
  AgentOverall,
  AgentProviderHour,
  AgentRequestRow,
  AgentRequestStats,
  AgentRow,
  AgentRtk,
  AgentSessionTrace,
  AgentStats,
  AgentTokenMix,
  AgentToolRow,
  AgentTraceMarker,
  AgentTraceRow,
  AgentTraceSpan,
  AgentTraceSummary,
  AgentTraceToolStat,
  AgentView,
  AgentWindowInsight,
  AgentWindowPoint,
  AgentWindowSeries,
  JournalAgent,
  RangeKey,
} from './agent-types.ts';
import { homeDir, isRecord } from './utils.ts';
import { priceResolver } from './pricing.ts';
import type { PriceHit } from './pricing.ts';
import { usageDbPath } from './usage-store.ts';
import { readRtkGainByVerb, rtkGainFailure } from './rtk-gain.ts';
import { readTokenfoldDoctorAsync, readTokenfoldSavingsAsync, readTokenfoldStats } from './tokenfold-gain.ts';
import { tokenfoldProxyPort } from './tokenfold-proxy.ts';
import { describeTokenfoldRoute, readTokenfoldRoute } from './tokenfold-routing.ts';
import type { RtkAdoption } from './usage-ledger.ts';
import { hostOfSessionFile, readRtkAdoption, readSessionText, usdCost } from './usage-ledger.ts';
import { codexModelIdentity, codexTotalKey, looksLikeCodexTranscript, parseCodexTranscript } from './codex-transcript.ts';

export const RANGES: readonly RangeKey[] = ['1h', '24h', '7d', '30d', '90d', 'all'];

export function isRangeKey(v: unknown): v is RangeKey {
  return typeof v === 'string' && (RANGES as readonly string[]).includes(v);
}

/** A page fetches only the parts it renders, so a route payload stays small. */

export const AGENT_VIEWS: readonly AgentView[] = [
  'all',
  'overview',
  'models',
  'providers',
  'costs',
  'carbon',
  'requests',
  'errors',
  'traces',
  'tools',
  'projects',
  'summary',
];

export function isAgentView(v: unknown): v is AgentView {
  return typeof v === 'string' && (AGENT_VIEWS as readonly string[]).includes(v);
}

/** Query group names, matching the blocks readStatsDb issues. */
const VIEW_PARTS: Record<AgentView, readonly string[]> = {
  all: [
    'overall',
    'byModel',
    'byProvider',
    'byAgentType',
    'byProject',
    'series',
    'hourOfDay',
    'recent',
    'errors',
    'traces',
    'seriesByProvider',
    'modelSeries',
    'modelPerformance',
    'tools',
    'windows',
    'providerHourly',
  ],
  overview: [
    'overall',
    'byModel',
    'byProvider',
    'byAgentType',
    'byProject',
    'series',
    'hourOfDay',
    'recent',
    'seriesByProvider',
    'modelSeries',
  ],
  models: ['overall', 'byModel', 'modelSeries', 'modelPerformance', 'series'],
  providers: ['overall', 'byProvider', 'series', 'seriesByProvider', 'providerHourly', 'windows'],
  // `modelSeries` feeds the per-model stack, so the page's first paint is not an empty chart.
  costs: ['overall', 'byModel', 'series', 'modelSeries'],
  // The Carbon page needs the same two facts as Costs: per-model output tokens and the mix.
  carbon: ['overall', 'byModel'],
  requests: ['overall', 'recent'],
  errors: ['errors', 'overall', 'byModel', 'recent'],
  traces: ['traces'],
  tools: ['overall', 'tools'],
  projects: ['overall', 'byProject'],
  // What the MCP server's two tools read: the totals, the two breakdowns, and the session rows. Building
  // the dashboard's full `all` view here cost about 54MB of resident memory for a 0.1MB answer.
  summary: ['overall', 'byModel', 'byProvider', 'traces'],
};

/** Window length in ms. `all` has no cutoff, so it reads as 0. */
const RANGE_MS: Record<RangeKey, number> = {
  '1h': 3_600_000,
  '24h': 86_400_000,
  '7d': 604_800_000,
  '30d': 2_592_000_000,
  '90d': 7_776_000_000,
  all: 0,
};

/** Bucket width per range, measured against the reference: 5 minutes, then 1 hour, then 1 day. */
const BUCKET_MS: Record<RangeKey, number> = {
  '1h': 300_000,
  '24h': 3_600_000,
  '7d': 86_400_000,
  '30d': 86_400_000,
  '90d': 86_400_000,
  all: 86_400_000,
};

/** A series never renders more than this many buckets; a wider span coarsens the bucket. */
const MAX_BUCKETS = 1500;

const RECENT_LIMIT = 200;
const ERROR_LIMIT = 300;
const TRACE_LIMIT = 300;
const TOOL_MODEL_LIMIT = 300;
/** Folded verb rows the Tools page can show before the tail folds into one row. */
const RTK_VERB_ROWS = 40;
const SERIES_PROVIDERS = 8;
const SERIES_MODELS = 12;

/** The store every metric but subscription quota reads, kept in step by `tersio usage`. */
export function statsDbPath(): string {
  return process.env.TERSIO_AGENT_STATS_DB ?? usageDbPath();
}

/** Quota snapshots. Only omp records these, so this stays omp's own database. */
export function agentDbPath(): string {
  return process.env.TERSIO_AGENT_SESSIONS_DB ?? path.join(homeDir(), '.omp', 'agent', 'agent.db');
}

/** The usage store records whole-request cost, not its billing-component split. */
function costMixOf(f: Facts): AgentCostMix {
  return { input: null, output: null, cacheRead: null, cacheWrite: null, total: f.costUsd };
}

/** Throughput and first-token latency for one model and provider in one bucket. */

/** One session row on the Traces page: a root session with its child transcripts folded in. */

/** The Requests page summary row: whole-range counts and totals; `shipped` counts rows that rode along. */

/** Peak burn hours: one row per provider per local hour. */

/** One account's utilization series inside one window. */

/** What one subscription window costs in quota terms. */

/** Kind of one trace span: a user turn, a model call, a tool call, or session metadata. */

/** One span on the flamegraph: an interval with the identity and cost of the work it holds. */

/** A mode or title change: drawn as a diamond on the timeline. */

/** One flamegraph row: the main session, or a subagent's own row. */

/** Duration totals for one tool across the session: total, mean, and the longest single call. */

/** The nine headline figures the reference trace view opens with. */

/** rtk's own savings, read from its history, plus how much of the bash work it took. */

/** A read that never ran, so a page draws "not measured" rather than a row of zeros. */
const EMPTY_RTK: AgentRtk = {
  measured: false,
  failure: '',
  commands: 0,
  input: 0,
  saved: 0,
  avgPct: 0,
  byVerb: [],
  bashCalls: 0,
  eligibleCalls: 0,
  rtkCalls: 0,
  missedCalls: 0,
  adoptionPct: 0,
};

/** rtk's savings and adoption for one range. rtk's database is second, so its failure never fails the page. */
function readRtk(cutoff: number): AgentRtk {
  const gain = readRtkGainByVerb(RTK_VERB_ROWS, cutoff > 0 ? cutoff : undefined);
  let adoption: RtkAdoption;
  try {
    adoption = readRtkAdoption();
  } catch {
    adoption = { sessions: 0, bashCalls: 0, eligibleCalls: 0, rtkCalls: 0, missedCalls: 0, adoptionPct: 0, byHost: {} };
  }
  return {
    measured: gain.measured,
    failure: gain.measured ? '' : (rtkGainFailure() ?? ''),
    commands: gain.commands,
    input: gain.input,
    saved: gain.saved,
    avgPct: gain.avgPct,
    byVerb: gain.byCommand,
    bashCalls: adoption.bashCalls,
    eligibleCalls: adoption.eligibleCalls,
    rtkCalls: adoption.rtkCalls,
    missedCalls: adoption.missedCalls,
    adoptionPct: adoption.adoptionPct,
  };
}

/** Tokenfold's durable compression savings, read through its own `savings --json`. */

/** A read that never ran, so a page draws "not measured" rather than a row of zeros. */
const EMPTY_TOKENFOLD: AgentTokenfold = {
  measured: false,
  failure: '',
  tokensSaved: 0,
  tokensBefore: 0,
  costUsd: 0,
  calls: 0,
  savingsPercent: 0,
  todayTokens: 0,
  last7Tokens: 0,
  last30Tokens: 0,
  byClient: [],
  proxy: { measured: false, failure: '', requests: 0, compressed: 0, tokensSaved: 0, avgCompressionPct: 0 },
  routes: [],
  routing: { measured: false, failure: '', proxyUp: false, routedAgents: 0, failing: [] },
};

/** Tokenfold's savings for the ledger's own windows; it aggregates, so no cutoff of ours applies. */
export async function readTokenfoldReport(): Promise<AgentTokenfold> {
  const [gain, doctor] = await Promise.all([
    readTokenfoldSavingsAsync(),
    readTokenfoldDoctorAsync({ port: tokenfoldProxyPort() }),
  ]);
  const proxyStats = readTokenfoldStats();
  const routes = ['omp', 'opencode'].map((host) => {
    const route = readTokenfoldRoute(host);
    return { host, measured: route.measured, routed: route.routed, text: describeTokenfoldRoute(route) };
  });
  // A check about spend policy is advice, not routing health: it reads the same on a machine that
  // works, so it would sit in the Tools page as a permanent warning nobody can clear.
  const ADVISORY = new Set(['budget']);
  const failing = doctor.checks
    .filter((check) => (check.status === 'fail' || check.status === 'warn') && !ADVISORY.has(check.name))
    .map((check) => ({ name: check.name, status: check.status, summary: check.summary, hint: check.hint }));
  const proxy = doctor.checks.find((check) => check.name === 'proxy');
  return {
    measured: gain.measured,
    failure: gain.measured ? '' : gain.failure,
    tokensSaved: gain.lifetime.tokensSaved,
    tokensBefore: gain.lifetime.tokensBefore,
    costUsd: gain.lifetime.costUsd,
    calls: gain.lifetime.calls,
    savingsPercent: gain.lifetime.savingsPercent,
    todayTokens: gain.windows.today.tokensSaved,
    last7Tokens: gain.windows.last7Days.tokensSaved,
    last30Tokens: gain.windows.last30Days.tokensSaved,
    byClient: gain.byClient,
    proxy: proxyStats,
    routes,
    routing: {
      measured: doctor.measured,
      failure: doctor.failure,
      proxyUp: proxy?.status === 'pass',
      routedAgents: doctor.checks.filter(
        (check) => check.status === 'pass' && check.name !== 'proxy' && check.name !== 'tls trust',
      ).length,
      failing,
    },
  };
}

export function emptyAgentStats(range: RangeKey = '24h'): AgentStats {
  return {
    available: false,
    range,
    bucketMs: BUCKET_MS[range],
    cutoff: 0,
    generatedAt: Date.now(),
    overall: {
      requests: 0,
      failed: 0,
      successful: 0,
      errorRate: 0,
      cacheRate: 0,
      costUsd: 0,
      unpricedRequests: 0,
      avgDurationMs: 0,
      avgTtftMs: 0,
      avgTokensPerSecond: 0,
      maxDurationMs: null,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
      costMix: { input: null, output: null, cacheRead: null, cacheWrite: null, total: 0 },
      firstTs: null,
      lastTs: null,
    },
    byModel: [],
    byProvider: [],
    byProject: [],
    byAgentType: [],
    series: [],
    seriesByProvider: [],
    modelSeries: [],
    modelPerformance: [],
    hourOfDay: [],
    topModels: [],
    recent: [],
    errorGroups: [],
    errorModels: [],
    traces: [],
    tools: [],
    toolsByModel: [],
    toolSeries: [],
    rtk: EMPTY_RTK,
    tokenfold: EMPTY_TOKENFOLD,
    usageSeries: [],
    windowInsights: [],
    providerHourly: [],
    requestStats: {
      requests: 0,
      failed: 0,
      aborted: 0,
      tokens: 0,
      costUsd: 0,
      unpriced: 0,
      shipped: 0,
      medianDurationMs: 0,
      p95DurationMs: 0,
      medianTtftMs: 0,
      oldest: null,
      newest: null,
    },
    errors: [],
  };
}

/** Rows from a read-only script, tab-separated: whichever engine this host has answers it. */
export function sqliteScript(db: string, script: string): string {
  return sqliteRead(db, script);
}

type SqlRead = (sql: string) => string;

function readerFor(db: string, read?: SqlRead): SqlRead {
  return read ?? ((sql) => sqliteScript(db, sql));
}

/** One call per query: an unavailable table leaves its key absent, so a partial schema still reads. */
function readBlocks(
  db: string,
  queries: Array<[name: string, sql: string]>,
  read?: SqlRead,
): Map<string, string[][]> {
  const run = readerFor(db, read);
  const map = new Map<string, string[][]>();
  for (const [name, sql] of queries) {
    try {
      map.set(
        name,
        run(sql)
          .split('\n')
          .filter((line) => line.trim())
          .map((line) => line.split('\t')),
      );
    } catch {
      /* an unavailable table leaves its key absent */
    }
  }
  return map;
}

/** The reset watermark `clearUsageDb` writes, or 0 before any reset. */
function resetAt(db: string, read?: SqlRead): number {
  const at = Number(readBlocks(db, [['reset', `SELECT v FROM meta WHERE k = 'reset_at'`]], read).get('reset')?.[0]?.[0]);
  return Number.isFinite(at) && at > 0 ? at : 0;
}

function tableColumns(db: string, table: string, read?: SqlRead): Set<string> {
  try {
    const out = readerFor(db, read)(`SELECT name FROM pragma_table_info('${table}');\n`);
    return new Set(
      out
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean),
    );
  } catch {
    return new Set();
  }
}

function num(v: string | undefined): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function numOrNull(v: string | undefined): number | null {
  if (v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** A text column must stay on one line: the parser splits rows on tabs and newlines. */
function txt(column: string): string {
  return `replace(replace(replace(COALESCE(${column}, ''), char(10), ' '), char(13), ' '), char(9), ' ')`;
}

/** The additive facts every messages group reads. */
function messageFacts(): string {
  return [
    'COUNT(*)',
    `SUM(CASE WHEN ${COL.stopReason} = 'error' THEN 1 ELSE 0 END)`,
    `SUM(${COL.input})`,
    `SUM(${COL.output})`,
    `SUM(${COL.cacheRead})`,
    `SUM(${COL.cacheWrite})`,
    `SUM(${COL.total})`,
    `TOTAL(${COL.costTotal})`,
    `SUM(${COL.unpriced})`,
    `TOTAL(${COL.duration})`,
    `COUNT(${COL.duration})`,
    `TOTAL(${COL.ttft})`,
    `COUNT(${COL.ttft})`,
    `TOTAL(CASE WHEN ${COL.duration} > 0 THEN ${COL.output} * 1000.0 / ${COL.duration} END)`,
    `COUNT(CASE WHEN ${COL.duration} > 0 THEN 1 END)`,
    `MIN(${COL.timestamp})`,
    `MAX(${COL.timestamp})`,
    `MAX(${COL.duration})`,
  ].join(', ');
}

/** Column order of a recent or error row; the folder follows whichever columns the store carries. */
function requestColumns(folder: string): string {
  return [
    COL.timestamp,
    COL.provider,
    COL.model,
    folder,
    COL.api,
    COL.input,
    COL.output,
    COL.cacheRead,
    COL.cacheWrite,
    COL.total,
    COL.costTotal,
    COL.unpriced,
    COL.duration,
    COL.ttft,
    COL.stopReason,
    COL.errorMessage,
    COL.agentType,
    COL.session,
    COL.entry,
    COL.host,
  ].join(', ');
}

interface Facts {
  requests: number;
  failed: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  costUsd: number;
  unpriced: number;
  durationSum: number;
  durationN: number;
  ttftSum: number;
  ttftN: number;
  tpsSum: number;
  tpsN: number;
  maxDurationMs: number | null;
  firstTs: number | null;
  lastTs: number | null;
}

function parseFacts(row: string[] | undefined, at: number): Facts {
  const g = (i: number): number => num(row?.[at + i]);
  return {
    requests: g(0),
    failed: g(1),
    input: g(2),
    output: g(3),
    cacheRead: g(4),
    cacheWrite: g(5),
    total: g(6),
    costUsd: g(7),
    unpriced: g(8),
    durationSum: g(9),
    durationN: g(10),
    ttftSum: g(11),
    ttftN: g(12),
    tpsSum: g(13),
    tpsN: g(14),
    firstTs: numOrNull(row?.[at + 15]),
    lastTs: numOrNull(row?.[at + 16]),
    maxDurationMs: numOrNull(row?.[at + 17]),
  };
}

function mix(f: Facts): AgentTokenMix {
  return { input: f.input, output: f.output, cacheRead: f.cacheRead, cacheWrite: f.cacheWrite, total: f.total };
}

const cacheRateOf = (f: Facts): number => (f.input + f.cacheRead > 0 ? f.cacheRead / (f.input + f.cacheRead) : 0);

function overallOf(f: Facts, savedCost = 0): AgentOverall {
  return {
    ...mix(f),
    costMix: costMixOf(f),
    requests: f.requests,
    failed: f.failed,
    successful: f.requests - f.failed,
    errorRate: f.requests > 0 ? f.failed / f.requests : 0,
    cacheRate: cacheRateOf(f),
    costUsd: f.costUsd,
    savedCost,
    unoptimizedCost: f.costUsd + savedCost,
    unpricedRequests: f.unpriced,
    avgDurationMs: f.durationN > 0 ? f.durationSum / f.durationN : 0,
    avgTtftMs: f.ttftN > 0 ? f.ttftSum / f.ttftN : 0,
    avgTokensPerSecond: f.tpsN > 0 ? f.tpsSum / f.tpsN : 0,
    maxDurationMs: f.maxDurationMs,
    firstTs: f.firstTs,
    lastTs: f.lastTs,
  };
}

type PriceLookup = (model: string) => PriceHit;

function rowOf(key: string, f: Facts, models: number, priceOf: PriceLookup, provider = ''): AgentRow {
  let savedCost = 0;
  if (f.costUsd > 0 && f.cacheRead > 0) {
    const p = priceOf(key).price;
    savedCost = (f.cacheRead * Math.max(0, p.input - p.cacheRead)) / 1_000_000;
  }
  const unoptimizedCost = f.costUsd + savedCost;
  return {
    ...mix(f),
    key,
    provider,
    costMix: costMixOf(f),
    requests: f.requests,
    failed: f.failed,
    errorRate: f.requests > 0 ? f.failed / f.requests : 0,
    cacheRate: cacheRateOf(f),
    costUsd: f.costUsd,
    savedCost,
    unoptimizedCost,
    unpricedRequests: f.unpriced,
    avgDurationMs: f.durationN > 0 ? f.durationSum / f.durationN : 0,
    avgTtftMs: f.ttftN > 0 ? f.ttftSum / f.ttftN : 0,
    avgTokensPerSecond: f.tpsN > 0 ? f.tpsSum / f.tpsN : 0,
    firstTs: f.firstTs,
    lastTs: f.lastTs,
    models,
  };
}

function rangeWhere(cutoff: number, column = 'timestamp'): string {
  return cutoff > 0 ? `WHERE ${column} >= ${Math.floor(cutoff)}` : '';
}

/** Utilization is a fraction with float noise; four decimals keep the payload small. */
function round4(v: number | null): number | null {
  return v === null ? null : Math.round(v * 1e4) / 1e4;
}

function bucketSize(range: RangeKey, firstTs: number | null, lastTs: number | null): number {
  const base = BUCKET_MS[range];
  if (firstTs === null || lastTs === null) return base;
  const span = Math.max(0, lastTs - firstTs);
  if (span / base <= MAX_BUCKETS) return base;
  return Math.max(base, Math.ceil(span / MAX_BUCKETS / base) * base);
}

/** A request row from its SQL column order. */
function toRequestRows(rows: string[][], priceOf: PriceLookup): AgentRequestRow[] {
  return rows.map((r) => {
    const costUsd = num(r[10]);
    const cacheRead = num(r[7]);
    const rate = priceOf(r[2] ?? '');
    const savedCost =
      !rate.known || num(r[11]) > 0
        ? null
        : costUsd > 0
          ? (cacheRead * Math.max(0, rate.price.input - rate.price.cacheRead)) / 1_000_000
          : 0;
    return {
      ts: num(r[0]),
      provider: r[1] ?? '',
      model: r[2] ?? '',
      project: r[3] ?? '',
      api: r[4] ?? '',
      input: num(r[5]),
      output: num(r[6]),
      cacheRead,
      cacheWrite: num(r[8]),
      totalTokens: num(r[9]),
      costUsd,
      savedCost,
      unoptimizedCost: savedCost === null ? null : costUsd + savedCost,
      unpriced: num(r[11]) > 0,
      durationMs: numOrNull(r[12]),
      ttftMs: numOrNull(r[13]),
      stopReason: r[14] ?? '',
      errorMessage: r[15] || null,
      agentType: r[16] ?? '',
      sessionFile: r[17] ?? '',
      entryId: r[18] ?? '',
      host: r[19] ?? '',
    };
  });
}

function readStatsDb(
  db: string,
  cutoff: number,
  bucketMs: number,
  parts: Set<string>,
  offset = 0,
  hasCwd = true,
  resetFloor = 0,
  read?: SqlRead,
): Partial<AgentStats> {
  const where = rangeWhere(cutoff, COL.timestamp);
  const errorWhere = `WHERE ${COL.stopReason} = 'error'${cutoff > 0 ? ` AND ${COL.timestamp} >= ${Math.floor(cutoff)}` : ''}`;
  const from = SOURCE;
  const folder = folderExpr(hasCwd);
  const folderFromFiles = folderOnFiles(hasCwd);
  const fromWithProjects = `${from} JOIN file_projects fp ON fp.id = f.id`;

  const out = readBlocks(
    db,
    [
      ['overall', `SELECT ${messageFacts()} FROM ${from} ${where}`],
      [
        'byModel',
        `SELECT ${COL.model}, ${COL.provider}, ${messageFacts()} FROM ${from} ${where} GROUP BY 1, 2 ORDER BY 3 DESC`,
      ],
      [
        'byProvider',
        `SELECT ${COL.provider}, COUNT(DISTINCT ${COL.model}), ${messageFacts()} FROM ${from} ${where} GROUP BY 1 ORDER BY 3 DESC`,
      ],
      ['byAgentType', `SELECT ${COL.agentType}, ${messageFacts()} FROM ${from} ${where} GROUP BY 1 ORDER BY 2 DESC`],
      [
        'byProject',
        `${FILE_PROJECTS_CTE} SELECT ${folderFromFiles}, ${messageFacts()} FROM ${fromWithProjects} ${where} GROUP BY 1 ORDER BY 2 DESC`,
      ],
      [
        'series',
        `SELECT (${COL.bucket} / ${bucketMs}) * ${bucketMs}, COUNT(*),
        SUM(CASE WHEN ${COL.stopReason} = 'error' THEN 1 ELSE 0 END),
        SUM(${COL.total}), TOTAL(${COL.costTotal}) FROM ${from} ${where} GROUP BY 1 ORDER BY 1`,
      ],
      [
        'hourOfDay',
        `SELECT CAST(strftime('%H', ${COL.bucket} / 1000, 'unixepoch', 'localtime') AS INTEGER),
        COUNT(*), SUM(CASE WHEN ${COL.stopReason} = 'error' THEN 1 ELSE 0 END), SUM(${COL.total}), TOTAL(${COL.costTotal})
        FROM ${from} ${where} GROUP BY 1 ORDER BY 1`,
      ],
      [
        'recent',
        `SELECT ${requestColumns(folder)} FROM ${from} ${where} ORDER BY ${COL.timestamp} DESC LIMIT ${RECENT_LIMIT} OFFSET ${Math.max(0, Math.floor(offset))}`,
      ],
      [
        'errors',
        `SELECT ${requestColumns(folder)} FROM ${from} ${errorWhere} ORDER BY ${COL.timestamp} DESC LIMIT ${ERROR_LIMIT}`,
      ],
      [
        'traces',
        `${FILE_PROJECTS_CTE} SELECT ${COL.session}, MAX(${folderFromFiles}),
        COUNT(*), SUM(${COL.total}), TOTAL(${COL.costTotal}), SUM(${COL.unpriced}),
        MIN(${COL.timestamp}), MAX(${COL.timestamp} + COALESCE(${COL.duration}, 0))
        FROM ${fromWithProjects} ${where} GROUP BY 1 ORDER BY 8 DESC LIMIT ${TRACE_LIMIT}`,
      ],
    ]
      .filter(([name]) => parts.has(name))
      .map(([name, sql]) => [name, sql] as [string, string]),
    read,
  );

  // Models and tools are keyed by root, so a child outside the window still folds into its session; only a reset cuts them.
  const traces: AgentTraceRow[] = [];
  if (parts.has('traces')) {
    const traceIndex = readTraceIndex(db, resetFloor, read);
    traces.push(
      ...foldTraces(
        (out.get('traces') ?? []).map((r) => {
          // Both readers are keyed by root, so every file of a session reads the session's totals.
          const root = rootSessionFile(r[0] ?? '');
          return {
            sessionFile: r[0] ?? '',
            project: r[1] ?? '',
            cwd: '',
            title: null,
            requests: num(r[2]),
            tokens: num(r[3]),
            costUsd: num(r[4]),
            unpriced: num(r[5]),
            models: traceIndex.models.get(root) ?? [],
            toolCalls: traceIndex.toolCounts.get(root) ?? 0,
            subagents: 0,
            firstTs: num(r[6]),
            lastTs: num(r[7]),
          };
        }),
      ),
    );
    applySessionMetadata(traces);
  }

  const priceOf = priceResolver();
  const errorRows = toRequestRows(out.get('errors') ?? [], priceOf);
  const errorCounts = new Map<string, AgentErrorModelRow>();
  for (const row of errorRows) {
    const key = `${row.model}\u0000${row.provider}`;
    const hit = errorCounts.get(key);
    if (hit) hit.count += 1;
    else errorCounts.set(key, { model: row.model, provider: row.provider, count: 1 });
  }

  const byModel = (out.get('byModel') ?? []).map((r) => rowOf(r[0] ?? '', parseFacts(r, 2), 0, priceOf, r[1] ?? ''));

  const savedCost = byModel.reduce((acc, r) => acc + (r.savedCost ?? 0), 0);
  return {
    overall: overallOf(parseFacts(out.get('overall')?.[0], 0), savedCost),
    byModel,
    byProvider: (out.get('byProvider') ?? []).map((r) =>
      rowOf(r[0] ?? '', parseFacts(r, 2), num(r[1]), priceOf, r[0] ?? ''),
    ),
    byProject: (out.get('byProject') ?? []).map((r) => rowOf(r[0] ?? '', parseFacts(r, 1), 0, priceOf)),
    byAgentType: (out.get('byAgentType') ?? []).map((r) => {
      const f = parseFacts(r, 1);
      return { ...mix(f), agentType: r[0] ?? '', requests: f.requests, costUsd: f.costUsd };
    }),
    series: (out.get('series') ?? []).map((r) => ({
      ts: num(r[0]),
      requests: num(r[1]),
      errors: num(r[2]),
      tokens: num(r[3]),
      costUsd: num(r[4]),
    })),
    hourOfDay: (out.get('hourOfDay') ?? []).map((r) => ({
      hour: num(r[0]),
      requests: num(r[1]),
      errors: num(r[2]),
      tokens: num(r[3]),
      costUsd: num(r[4]),
    })),
    recent: toRequestRows(out.get('recent') ?? [], priceOf),
    errorGroups: groupErrors(errorRows),
    errors: errorRows,
    errorModels: [...errorCounts.values()].toSorted((a, b) => b.count - a.count),
    traces: traces,
  };
}

/** Fold every child transcript into its root session, or a row per file would show one row per subagent. */
export function foldTraces(rows: AgentTraceRow[]): AgentTraceRow[] {
  const byRoot = new Map<string, AgentTraceRow>();
  for (const row of rows) {
    // DeepSeek Harness ships its own Trajectory view; Tersio's flamegraph would only duplicate it.
    if (hostOfSessionFile(row.sessionFile) === 'dsh') continue;
    const rootFile = rootSessionFile(row.sessionFile);
    const held = byRoot.get(rootFile);
    if (!held) {
      byRoot.set(rootFile, { ...row, sessionFile: rootFile, models: [...row.models] });
      continue;
    }
    held.requests += row.requests;
    held.tokens += row.tokens;
    held.costUsd += row.costUsd;
    held.unpriced += row.unpriced;
    held.models = [...new Set([...held.models, ...row.models])].toSorted();
    held.firstTs = Math.min(held.firstTs, row.firstTs);
    held.lastTs = Math.max(held.lastTs, row.lastTs);
    held.subagents += 1;
  }
  return [...byRoot.values()]
    .map((row) => ({ ...row, models: row.models.toSorted() }))
    .toSorted((a, b) => b.lastTs - a.lastTs);
}

/** The root session file for a transcript, which is itself when it is already a root. Splits on whichever separator the stored path uses: a Windows run writes `\`. */
export function rootSessionFile(sessionFile: string): string {
  // Codex lays sessions out as sessions/<year>/<month>/<day>/rollout-*.jsonl, not as a root/child tree.
  if (hostOfSessionFile(sessionFile) === 'codex') return sessionFile;
  const marker = sessionFile.includes('/sessions/') ? '/sessions/' : '\\sessions\\';
  const at = sessionFile.indexOf(marker);
  if (at < 0) return sessionFile;
  const base = sessionFile.slice(0, at + marker.length);
  const parts = sessionFile.slice(at + marker.length).split(marker[0]);
  // `<project>/<root>.jsonl` is a root; `<project>/<root>/<child>.jsonl` belongs to that root.
  if (parts.length < 3) return sessionFile;
  // Rejoined with the same separator, so a child's root matches its root file exactly.
  return `${base}${parts[0]}${marker[0]}${parts[1]}.jsonl`;
}

/** Same normalization as the reference: ids and counters collapse, an HTTP status does not. */
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const PREFIXED_ID_RE = /\b(?:req|msg|call|toolu|chatcmpl|resp|run|gen)[-_][A-Za-z0-9_-]{6,}/g;
const HEX_RE = /\b[0-9a-f]{12,}\b/gi;
const NUMBER_RE = /(?<![\w.-])\d+(?:\.\d+)?/g;
const HTTP_STATUS_RE = /^[1-5]\d\d$/;
const SIGNATURE_MAX = 180;

export function errorSignature(message: string | null): string {
  if (!message?.trim()) return 'Unknown error';
  const normalized = message
    .replace(/\s+/g, ' ')
    .trim()
    .replace(UUID_RE, '<id>')
    .replace(PREFIXED_ID_RE, '<id>')
    .replace(HEX_RE, '<hex>')
    .replace(NUMBER_RE, (n) => (HTTP_STATUS_RE.test(n) ? n : 'N'));
  return normalized.length > SIGNATURE_MAX ? `${normalized.slice(0, SIGNATURE_MAX - 1)}…` : normalized;
}

function groupErrors(rows: AgentRequestRow[]): AgentErrorGroup[] {
  const groups = new Map<string, AgentErrorGroup>();
  for (const row of rows) {
    const signature = errorSignature(row.errorMessage);
    const hit = groups.get(signature);
    if (!hit) {
      groups.set(signature, {
        signature,
        count: 1,
        firstSeen: row.ts,
        lastSeen: row.ts,
        latest: row,
        models: [{ model: row.model, provider: row.provider, count: 1 }],
      });
      continue;
    }
    hit.count += 1;
    hit.firstSeen = Math.min(hit.firstSeen, row.ts);
    hit.lastSeen = Math.max(hit.lastSeen, row.ts);
    const model = hit.models.find((m) => m.model === row.model && m.provider === row.provider);
    if (model) model.count += 1;
    else hit.models.push({ model: row.model, provider: row.provider, count: 1 });
    if (row.ts >= hit.latest.ts) hit.latest = row;
  }
  return [...groups.values()]
    .map((g) => ({ ...g, models: g.models.toSorted((a, b) => b.count - a.count) }))
    .toSorted((a, b) => b.count - a.count || b.lastSeen - a.lastSeen);
}

function readProviderSeries(
  db: string,
  cutoff: number,
  bucketMs: number,
  read?: SqlRead,
): Array<{ provider: string; points: AgentBucket[] }> {
  const out = readBlocks(
    db,
    [
      [
        'providerSeries',
        `SELECT ${COL.provider}, (${COL.bucket} / ${bucketMs}) * ${bucketMs},
      COUNT(*), SUM(${COL.total}), TOTAL(${COL.costTotal})
      FROM ${SOURCE} ${rangeWhere(cutoff, COL.timestamp)} GROUP BY 1, 2 ORDER BY 1, 2`,
      ],
    ],
    read,
  );
  const perProvider = new Map<string, { cost: number; points: AgentBucket[] }>();
  for (const r of out.get('providerSeries') ?? []) {
    const provider = r[0] ?? '';
    const held = perProvider.get(provider) ?? { cost: 0, points: [] };
    const point: AgentBucket = { ts: num(r[1]), requests: num(r[2]), errors: 0, tokens: num(r[3]), costUsd: num(r[4]) };
    held.points.push(point);
    held.cost += point.costUsd;
    perProvider.set(provider, held);
  }
  return [...perProvider.entries()]
    .toSorted((a, b) => b[1].cost - a[1].cost)
    .slice(0, SERIES_PROVIDERS)
    .map(([provider, held]) => ({ provider, points: held.points }));
}

/** Tool calls per message. A row carrying `tc` holds one fact per call; an older row holds names only. */
function readToolSeries(db: string, cutoff: number, bucketMs: number, read?: SqlRead): Partial<AgentStats> {
  const where = `WHERE ${COL.timestamp} >= ${Math.floor(cutoff)}`;
  // `tc` wins when present: it carries the argument and result sizes and the error flag per call.
  const entries = `CASE WHEN m.tc LIKE '[%' THEN m.tc WHEN m.tools LIKE '[%' THEN m.tools ELSE '[]' END`;
  const from = `${SOURCE}, json_each(${entries}) te`;
  // A facts row holds objects; a names-only row holds plain strings, which read as a call with no size.
  const name = `CASE WHEN te.type = 'object' THEN json_extract(te.value,'$.n') ELSE te.value END`;
  const args = `CASE WHEN te.type = 'object' THEN COALESCE(json_extract(te.value,'$.a'),0) ELSE 0 END`;
  const result = `CASE WHEN te.type = 'object' THEN COALESCE(json_extract(te.value,'$.r'),0) ELSE 0 END`;
  const failed = `CASE WHEN te.type = 'object' THEN COALESCE(json_extract(te.value,'$.e'),0) ELSE 0 END`;
  const out = readBlocks(
    db,
    [
      [
        'toolRows',
        `SELECT (${COL.bucket} / ${bucketMs}) * ${bucketMs},
        ${name}, ${COL.model}, ${COL.provider},
        COUNT(*), TOTAL(${COL.total}), TOTAL(${COL.output}), TOTAL(${COL.costTotal}),
        MAX(${COL.timestamp}), TOTAL(${args}), TOTAL(${result}), TOTAL(${failed}), MIN(te.key)
        FROM ${from} ${where} GROUP BY 1, 2, 3, 4 ORDER BY 1`,
      ],
    ],
    read,
  );

  interface ToolAgg {
    tool: string;
    model: string;
    provider: string;
    calls: number;
    totalTokensShare: number;
    outputTokensShare: number;
    costShare: number;
    lastUsed: number | null;
    argsChars: number;
    resultChars: number;
    errors: number;
    firstSeen: number;
    order: number;
  }
  const aggregate = (
    map: Map<string, ToolAgg>,
    key: string,
    seed: Pick<ToolAgg, 'tool' | 'model' | 'provider'>,
    r: string[],
    order: number,
  ): void => {
    let row = map.get(key);
    if (!row) {
      row = {
        ...seed,
        calls: 0,
        totalTokensShare: 0,
        outputTokensShare: 0,
        costShare: 0,
        lastUsed: null,
        argsChars: 0,
        resultChars: 0,
        errors: 0,
        firstSeen: num(r[12]),
        order,
      };
      map.set(key, row);
    }
    row.calls += num(r[4]);
    row.totalTokensShare += num(r[5]);
    row.outputTokensShare += num(r[6]);
    row.costShare += num(r[7]);
    const last = numOrNull(r[8]);
    if (last !== null) row.lastUsed = row.lastUsed === null ? last : Math.max(row.lastUsed, last);
    row.argsChars += num(r[9]);
    row.resultChars += num(r[10]);
    row.errors += num(r[11]);
  };
  const asRow = (row: ToolAgg): AgentToolRow => ({
    tool: row.tool,
    calls: row.calls,
    errors: row.errors,
    argsChars: row.argsChars,
    resultChars: row.resultChars,
    totalTokensShare: row.totalTokensShare,
    outputTokensShare: row.outputTokensShare,
    costShare: row.costShare,
    unpricedShare: 0,
    lastUsed: row.lastUsed,
    model: row.model,
    provider: row.provider,
  });
  const byTool = new Map<string, ToolAgg>();
  const byToolModel = new Map<string, ToolAgg>();
  const series = new Map<string, { ts: number; tool: string; calls: number; errors: number; order: number }>();
  let order = 0;
  for (const r of out.get('toolRows') ?? []) {
    const ts = num(r[0]);
    const tool = r[1] ?? '';
    const model = r[2] ?? '';
    const provider = r[3] ?? '';
    aggregate(byTool, tool, { tool, model, provider }, r, order);
    aggregate(byToolModel, `${tool}\u0000${model}\u0000${provider}`, { tool, model, provider }, r, order);
    const seriesKey = `${ts}\u0000${tool}`;
    const point = series.get(seriesKey);
    if (point) {
      point.calls += num(r[4]);
      point.errors += num(r[11]);
    } else {
      series.set(seriesKey, { ts, tool, calls: num(r[4]), errors: num(r[11]), order });
    }
    order += 1;
  }
  return {
    tools: [...byTool.values()]
      .toSorted((a, b) => b.calls - a.calls || a.firstSeen - b.firstSeen || a.order - b.order)
      .map(asRow),
    toolsByModel: [...byToolModel.values()]
      .toSorted((a, b) => b.calls - a.calls || a.firstSeen - b.firstSeen || a.order - b.order)
      .slice(0, TOOL_MODEL_LIMIT)
      .map(asRow),
    toolSeries: [...series.values()]
      .toSorted((a, b) => a.ts - b.ts || a.order - b.order)
      .map(({ ts, tool, calls, errors }) => ({ ts, tool, calls, errors })),
  };
}

/** Distinct models and tool calls per root session, folded in one pass; rows before the reset watermark stay out. */
function readTraceIndex(
  db: string,
  resetFloor: number,
  read?: SqlRead,
): { models: Map<string, string[]>; toolCounts: Map<string, number> } {
  const models = new Map<string, Set<string>>();
  const toolCounts = new Map<string, number>();
  try {
    const out = readerFor(db, read)(
      `SELECT ${COL.session}, ${COL.model},
      SUM(CASE WHEN json_valid(m.tools) AND json_type(m.tools) = 'array' THEN json_array_length(m.tools) ELSE 0 END)
      FROM ${SOURCE} ${rangeWhere(resetFloor, COL.timestamp)} GROUP BY 1, 2;\n`,
    );
    for (const line of out.split('\n')) {
      if (!line.trim()) continue;
      const [file, model, count] = line.split('\t');
      if (!file) continue;
      const root = rootSessionFile(file);
      if (model) {
        const set = models.get(root) ?? new Set<string>();
        set.add(model);
        models.set(root, set);
      }
      toolCounts.set(root, (toolCounts.get(root) ?? 0) + num(count));
    }
  } catch {
    /* an unreadable table leaves the index empty */
  }
  return {
    models: new Map([...models.entries()].map(([file, set]) => [file, [...set].toSorted()])),
    toolCounts,
  };
}

/** A session's title and cwd: the `session` line carries the directory and the `title` line sits above it. */
function applySessionMetadata(traces: AgentTraceRow[]): void {
  for (const trace of traces) {
    if (!trace.sessionFile.endsWith('.jsonl')) continue;
    let fd: number | null = null;
    try {
      fd = fs.openSync(trace.sessionFile, 'r');
      const buffer = Buffer.alloc(32 * 1024);
      const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
      for (const line of buffer.toString('utf8', 0, read).split('\n')) {
        if (!line.trim()) continue;
        if (line.includes('"cwd"') && !trace.cwd) {
          const match = line.match(/"cwd"\s*:\s*"([^"]+)"/);
          if (match) trace.cwd = match[1];
        }
        if (line.includes('"title"') && !trace.title) {
          const match = line.match(/"title"\s*:\s*"([^"]*)"/);
          if (match) trace.title = match[1] || null;
        }
        if (trace.cwd && trace.title) break;
      }
    } catch {
      /* a file that no longer reads keeps its empty metadata */
    } finally {
      if (fd !== null) fs.closeSync(fd);
    }
  }
}

/** Daily tokens and cost for the busiest models: the Models table sparkline. */
function readModelSeries(
  db: string,
  cutoff: number,
  bucketMs: number,
  read?: SqlRead,
): Array<{ model: string; points: AgentBucket[] }> {
  const scope = rangeWhere(cutoff, COL.timestamp);
  const top = `${COL.model} IN (SELECT ${COL.model} FROM ${SOURCE} ${scope} GROUP BY ${COL.model} ORDER BY COUNT(*) DESC LIMIT ${SERIES_MODELS})`;
  const clause = scope ? `${scope} AND ${top}` : `WHERE ${top}`;
  const out = readBlocks(
    db,
    [
      [
        'modelSeries',
        `SELECT ${COL.model}, (${COL.bucket} / ${bucketMs}) * ${bucketMs},
      COUNT(*), SUM(${COL.total}), TOTAL(${COL.costTotal}) FROM ${SOURCE} ${clause} GROUP BY 1, 2 ORDER BY 1, 2`,
      ],
    ],
    read,
  );
  const perModel = new Map<string, AgentBucket[]>();
  for (const r of out.get('modelSeries') ?? []) {
    const model = r[0] ?? '';
    const points = perModel.get(model) ?? [];
    points.push({ ts: num(r[1]), requests: num(r[2]), errors: 0, tokens: num(r[3]), costUsd: num(r[4]) });
    perModel.set(model, points);
  }
  return [...perModel.entries()].map(([model, points]) => ({ model, points }));
}

/** Per-bucket throughput and ttft for the busiest models; a null average means no request carried timing. */
function readModelPerformance(
  db: string,
  cutoff: number,
  bucketMs: number,
  read?: SqlRead,
): Array<{ model: string; provider: string; points: AgentModelPerformancePoint[] }> {
  const scope = rangeWhere(cutoff, COL.timestamp);
  const top = `${COL.model} IN (SELECT ${COL.model} FROM ${SOURCE} ${scope} GROUP BY ${COL.model} ORDER BY COUNT(*) DESC LIMIT ${SERIES_MODELS})`;
  const clause = scope ? `${scope} AND ${top}` : `WHERE ${top}`;
  const out = readBlocks(
    db,
    [
      [
        'modelPerformance',
        `SELECT ${COL.model}, ${COL.provider}, (${COL.bucket} / ${bucketMs}) * ${bucketMs},
      COUNT(*),
      TOTAL(CASE WHEN ${COL.duration} > 0 THEN ${COL.output} * 1000.0 / ${COL.duration} END),
      COUNT(CASE WHEN ${COL.duration} > 0 THEN 1 END),
      TOTAL(${COL.ttft}),
      COUNT(${COL.ttft})
      FROM ${SOURCE} ${clause} GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
      ],
    ],
    read,
  );
  const groups = new Map<string, { model: string; provider: string; points: AgentModelPerformancePoint[] }>();
  for (const r of out.get('modelPerformance') ?? []) {
    const key = `${r[0] ?? ''}\u0000${r[1] ?? ''}`;
    const group = groups.get(key) ?? { model: r[0] ?? '', provider: r[1] ?? '', points: [] };
    const durationN = num(r[5]);
    const ttftN = num(r[7]);
    group.points.push({
      ts: num(r[2]),
      requests: num(r[3]),
      avgTokensPerSecond: durationN > 0 ? num(r[4]) / durationN : null,
      avgTtftMs: ttftN > 0 ? num(r[6]) / ttftN : null,
    });
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** Reference constants for the quota half, copied from the omp implementation. */
const WINDOW_RESET_DROP = 0.05;
const WINDOW_MIN_EXTRAPOLATION = 0.1;
const WINDOW_TARGET_PEAK = 0.9;
const WINDOW_EXHAUSTED = 0.999;
const WINDOW_MAX_POINTS = 400;

interface WindowSample {
  provider: string;
  accountKey: string;
  accountLabel: string;
  limitId: string;
  label: string;
  windowLabel: string;
  ts: number;
  usedFraction: number | null;
  baseline: boolean;
  exhausted: boolean;
}

/** Peak per bucket, so a utilization spike survives the cap. */
function downsampleWindow(points: AgentWindowPoint[]): AgentWindowPoint[] {
  if (points.length <= WINDOW_MAX_POINTS) return points;
  const first = points[0].ts;
  const last = points[points.length - 1].ts;
  const bucket = Math.max(1, Math.ceil((last - first) / WINDOW_MAX_POINTS));
  const out: AgentWindowPoint[] = [];
  let mark = -1;
  for (const point of points) {
    const b = Math.floor((point.ts - first) / bucket);
    if (b !== mark) {
      out.push(point);
      mark = b;
      continue;
    }
    const held = out[out.length - 1];
    if ((point.usedFraction ?? -1) >= (held.usedFraction ?? -1)) out[out.length - 1] = point;
  }
  return out;
}

/** Peak summed quota across accounts, forward-filling last known fractions (1.7 = 1.7 windows held). */
function peakConcurrent(samples: WindowSample[]): number {
  const events = samples
    .filter((sample) => !sample.baseline && sample.usedFraction !== null)
    .toSorted((a, b) => a.ts - b.ts);
  const current = new Map<string, number>();
  let sum = 0;
  let peak = 0;
  for (const event of events) {
    const fraction = event.usedFraction ?? 0;
    sum += fraction - (current.get(event.accountKey) ?? 0);
    current.set(event.accountKey, fraction);
    if (sum > peak) peak = sum;
  }
  return peak;
}

/** The limit label, plus the window label when it adds information. */
function windowDisplayLabel(sample: WindowSample): string {
  if (!sample.windowLabel || sample.label.toLowerCase().includes(sample.windowLabel.toLowerCase())) return sample.label;
  return `${sample.label} · ${sample.windowLabel}`;
}

/** Quota snapshots from agent.db, oldest first, with one pre-range sample per active account/window. */
function readWindowSamples(cutoff: number): WindowSample[] {
  const db = agentDbPath();
  if (!fs.existsSync(db) || tableColumns(db, 'usage_history').size === 0) return [];
  const fields = `${txt('provider')}, ${txt('account_key')}, ${txt('email')}, ${txt('account_id')},
    ${txt('limit_id')}, ${txt('label')}, ${txt('window_label')}, used_fraction, status`;
  const query =
    cutoff > 0
      ? `WITH active AS (
        SELECT DISTINCT provider, account_key, limit_id
        FROM usage_history ${rangeWhere(cutoff, 'recorded_at')}
      ), samples AS (
        SELECT id, provider, account_key, email, account_id, limit_id, label, window_label,
          used_fraction, status, 0 AS baseline, recorded_at
        FROM usage_history ${rangeWhere(cutoff, 'recorded_at')}
        UNION ALL
        SELECT previous.id, previous.provider, previous.account_key, previous.email, previous.account_id,
          previous.limit_id, previous.label, previous.window_label, previous.used_fraction, previous.status,
          1 AS baseline, previous.recorded_at
        FROM active
        JOIN usage_history AS previous ON previous.id = (
          SELECT candidate.id
          FROM usage_history AS candidate
          WHERE candidate.provider = active.provider AND candidate.account_key = active.account_key
            AND candidate.limit_id = active.limit_id AND candidate.recorded_at < ${Math.floor(cutoff)}
          ORDER BY candidate.recorded_at DESC, candidate.id DESC
          LIMIT 1
        )
      )
      SELECT ${fields}, baseline, recorded_at, id FROM samples ORDER BY recorded_at, id`
      : `SELECT ${fields}, 0 AS baseline, recorded_at, id FROM usage_history ORDER BY recorded_at, id`;
  const out = readBlocks(db, [['windows', query]]);
  return (out.get('windows') ?? []).map((r) => {
    const usedFraction = numOrNull(r[7]);
    const status = r[8] || null;
    return {
      provider: r[0] ?? '',
      accountKey: r[1] ?? '',
      accountLabel: r[2] || r[3] || r[1] || '',
      limitId: r[4] ?? '',
      label: r[5] ?? '',
      windowLabel: r[6] ?? '',
      usedFraction,
      exhausted: status === 'exhausted' || (usedFraction !== null && usedFraction >= WINDOW_EXHAUSTED),
      baseline: num(r[9]) === 1,
      ts: num(r[10]),
    };
  });
}

/** Window utilization; a window is one `(provider, limitId)` pair, since limits can share a duration. */
function computeWindows(
  samples: WindowSample[],
  tokensByProvider: Map<string, number>,
): { usageSeries: AgentWindowSeries[]; windowInsights: AgentWindowInsight[] } {
  const groups = new Map<string, WindowSample[]>();
  for (const sample of samples) {
    const key = `${sample.provider}\u0000${sample.limitId}`;
    const held = groups.get(key);
    if (held) held.push(sample);
    else groups.set(key, [sample]);
  }

  const usageSeries: AgentWindowSeries[] = [];
  const windowInsights: AgentWindowInsight[] = [];
  for (const group of groups.values()) {
    const first = group[0];
    const windowLabel = windowDisplayLabel(group[group.length - 1]);
    const accounts = new Map<string, WindowSample[]>();
    for (const sample of group) {
      const held = accounts.get(sample.accountKey);
      if (held) held.push(sample);
      else accounts.set(sample.accountKey, [sample]);
    }

    let activeAccounts = 0;
    let fractionConsumed = 0;
    let cycles = 0;
    let exhaustedEvents = 0;
    for (const [accountKey, accountSamples] of accounts) {
      const points: AgentWindowPoint[] = [];
      let previous: number | null = null;
      let wasExhausted = false;
      let hasRangeSample = false;
      for (const sample of accountSamples) {
        if (sample.baseline) {
          previous = sample.usedFraction;
          wasExhausted = sample.exhausted;
          continue;
        }
        hasRangeSample = true;
        points.push({
          ts: sample.ts,
          usedFraction: round4(sample.usedFraction),
          exhausted: sample.exhausted,
        });
        if (sample.exhausted && !wasExhausted) exhaustedEvents += 1;
        wasExhausted = sample.exhausted;
        if (sample.usedFraction === null) continue;
        if (previous !== null) {
          const delta = sample.usedFraction - previous;
          if (delta > 0) fractionConsumed += delta;
          else if (delta < -WINDOW_RESET_DROP) cycles += 1;
        }
        previous = sample.usedFraction;
      }
      if (!hasRangeSample) continue;
      activeAccounts += 1;
      usageSeries.push({
        provider: first.provider,
        accountKey,
        accountLabel: accountSamples[accountSamples.length - 1].accountLabel,
        windowKey: first.limitId,
        windowLabel,
        points: downsampleWindow(points),
      });
    }
    if (activeAccounts === 0) continue;

    const providerTokens = tokensByProvider.get(first.provider) ?? 0;
    const peak = peakConcurrent(group);
    windowInsights.push({
      provider: first.provider,
      windowKey: first.limitId,
      windowLabel,
      accounts: activeAccounts,
      cycles,
      fractionConsumed,
      estTokensPerWindow:
        providerTokens > 0 && fractionConsumed >= WINDOW_MIN_EXTRAPOLATION
          ? Math.round(providerTokens / fractionConsumed)
          : null,
      peakConcurrentFraction: peak,
      idealAccounts: Math.max(1, Math.ceil(peak / WINDOW_TARGET_PEAK)),
      exhaustedEvents,
    });
  }

  usageSeries.sort(
    (a, b) =>
      a.provider.localeCompare(b.provider) ||
      a.windowKey.localeCompare(b.windowKey) ||
      a.accountLabel.localeCompare(b.accountLabel),
  );
  windowInsights.sort((a, b) => a.provider.localeCompare(b.provider) || b.fractionConsumed - a.fractionConsumed);
  return { usageSeries, windowInsights };
}

/** OMP-host tokens per provider over the range: the currency a window insight extrapolates in. */
function readProviderTokens(db: string, cutoff: number, read?: SqlRead): Map<string, number> {
  const out = readBlocks(
    db,
    [
      [
        'providerTokens',
        `SELECT ${COL.provider}, SUM(${COL.total})
      FROM ${SOURCE} WHERE ${COL.host} = 'omp'${cutoff > 0 ? ` AND ${COL.timestamp} >= ${Math.floor(cutoff)}` : ''} GROUP BY 1`,
      ],
    ],
    read,
  );
  return new Map((out.get('providerTokens') ?? []).map((r) => [r[0] ?? '', num(r[1])]));
}

/** Peak burn hours: one row per provider per local hour, the shape the reference charts. */
function readProviderHourly(db: string, cutoff: number, read?: SqlRead): AgentProviderHour[] {
  const out = readBlocks(
    db,
    [
      [
        'providerHourly',
        `SELECT ${COL.provider},
      CAST(strftime('%H', ${COL.bucket} / 1000, 'unixepoch', 'localtime') AS INTEGER),
      SUM(${COL.total}), SUM(${COL.output}), COUNT(*)
      FROM ${SOURCE} ${rangeWhere(cutoff, COL.timestamp)} GROUP BY 1, 2`,
      ],
    ],
    read,
  );
  return (out.get('providerHourly') ?? []).map((r) => ({
    provider: r[0] ?? '',
    hour: num(r[1]),
    totalTokens: num(r[2]),
    outputTokens: num(r[3]),
    requests: num(r[4]),
  }));
}

/** Middle value, ignoring nulls. The Requests page summarises latency this way. */
function median(values: Array<number | null | undefined>): number {
  const nums = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).toSorted((a, b) => a - b);
  if (nums.length === 0) return 0;
  const mid = nums.length >> 1;
  return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

/** Requests summary; percentiles stay over the capped slice, so a p95 of 200 of 2,400 describes those 200. */
function computeRequestStats(rows: AgentRequestRow[], range?: AgentOverall): AgentRequestStats {
  const durations = rows.map((row) => row.durationMs);
  const sorted = durations
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    .toSorted((a, b) => a - b);
  const pick = (q: number): number =>
    sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  const times = rows.map((row) => row.ts);
  return {
    requests: range ? range.requests : rows.length,
    failed: range ? range.failed : rows.filter((row) => row.stopReason === 'error').length,
    aborted: rows.filter((row) => row.stopReason === 'aborted').length,
    tokens: range ? range.total : rows.reduce((sum, row) => sum + row.totalTokens, 0),
    costUsd: range ? range.costUsd : rows.reduce((sum, row) => sum + row.costUsd, 0),
    unpriced: range ? range.unpricedRequests : rows.filter((row) => row.unpriced).length,
    shipped: rows.length,
    medianDurationMs: median(durations),
    p95DurationMs: pick(0.95),
    medianTtftMs: median(rows.map((row) => row.ttftMs)),
    oldest: range ? range.firstTs : times.length ? Math.min(...times) : null,
    newest: range ? range.lastTs : times.length ? Math.max(...times) : null,
  };
}

/** How many spans one trace ships. A long session holds thousands; the transcript virtualises. */
const TRACE_SPAN_LIMIT = 6000;
/** How much of a message body a span carries: enough for one transcript line. */
const TRACE_DETAIL_MAX = 120;

/** First non-empty line of a message body, for the span's detail line. */
function firstLine(parts: Array<Record<string, unknown>>): string {
  const text = parts
    .map((part) => String(part.text ?? part.thinking ?? ''))
    .map((value) => value.replace(/\s+/g, ' ').trim())
    .find(Boolean);
  return text ? text.slice(0, TRACE_DETAIL_MAX) : '';
}

/** One line naming what a tool call was told to do: the command, the path, or the keys it carries. */
function argSummary(args: unknown): string {
  if (args === null || args === undefined) return '';
  if (typeof args === 'string') return args.replace(/\s+/g, ' ').trim().slice(0, TRACE_DETAIL_MAX);
  if (typeof args !== 'object') return String(args).slice(0, TRACE_DETAIL_MAX);
  const record = args as Record<string, unknown>;
  // The first of these reads as the call's subject; anything else falls back to the whole object.
  for (const key of ['command', 'path', 'file', 'pattern', 'query', 'url']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.replace(/\s+/g, ' ').trim().slice(0, TRACE_DETAIL_MAX);
  }
  try {
    return JSON.stringify(args).slice(0, TRACE_DETAIL_MAX);
  } catch {
    return '';
  }
}

/** How a request stopped, read from the assistant message's stop reason. */
function stopState(stopReason: string): AgentTraceSpan['stopped'] {
  if (stopReason === 'error') return 'failed';
  if (stopReason === 'aborted') return 'aborted';
  return 'completed';
}

/** Tool names that hand the work to another agent, for the Agents figure. */
const AGENT_TOOLS = new Set(['task', 'subagent']);

/** Claude Code writes its own event stream: api-request starts, assistant rows, and tool results. */
function looksLikeClaudeTranscript(text: string): boolean {
  for (const line of text.split('\n', 60)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (
        parsed.type === 'api-request'
          ? typeof parsed.id === 'string'
          : (typeof parsed.sessionId === 'string' &&
              (parsed.type === 'assistant' || parsed.type === 'user' || parsed.type === 'custom-title')) ||
            (parsed.type === 'assistant' && isRecord(parsed.message) && parsed.message.role === 'assistant')
      )
        return true;
    } catch {
      /* a partial line is not this host */
    }
  }
  return false;
}

interface ClaudeCall {
  id: string;
  name: string;
  args: string;
  start: number;
  end: number;
  isError: boolean;
  entryId: string;
}

interface ClaudeRequest {
  id: string;
  start: number;
  end: number;
  model: string;
  detail: string;
  tokens: number;
  costUsd: number;
  stopped: AgentTraceSpan['stopped'];
  entryId: string;
  calls: Map<string, ClaudeCall>;
}

function claudeUsage(usage: unknown): { input: number; output: number; cacheRead: number; cacheWrite: number } {
  if (!isRecord(usage)) return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const count = (key: string): number => {
    const value = usage[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  };
  return {
    input: count('input_tokens'),
    output: count('output_tokens'),
    cacheRead: count('cache_read_input_tokens'),
    cacheWrite: count('cache_creation_input_tokens'),
  };
}

/** One Claude transcript as spans: turns, one model span per API request, and each tool call. */
function readClaudeTrace(sessionFile: string, text: string, fallbackProject: string, limit: number): AgentSessionTrace {
  const starts = new Map<string, number>();
  const requests = new Map<string, ClaudeRequest>();
  const turns: Array<{ ts: number; detail: string; entryId: string }> = [];
  let title = '';
  let cwd = '';
  let firstTs = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const ts = Date.parse(String(parsed.timestamp ?? '')) || 0;
    if (ts && (!firstTs || ts < firstTs)) firstTs = ts;
    if (typeof parsed.cwd === 'string' && !cwd) cwd = parsed.cwd;
    if (parsed.type === 'custom-title' && typeof parsed.customTitle === 'string') title = parsed.customTitle;
    if (parsed.type === 'api-request' && typeof parsed.id === 'string') starts.set(parsed.id, ts);
    if (parsed.type !== 'assistant' && parsed.type !== 'user') continue;
    const message = isRecord(parsed.message) ? parsed.message : {};
    const content = Array.isArray(message.content)
      ? message.content
      : typeof message.content === 'string'
        ? [{ type: 'text', text: message.content }]
        : [];
    if (parsed.type === 'user') {
      const hasResult = content.some((part) => isRecord(part) && part.type === 'tool_result');
      for (const part of content) {
        if (!isRecord(part) || part.type !== 'tool_result') continue;
        const id = String(part.tool_use_id ?? '');
        const call = id ? findClaudeCall(requests, id) : undefined;
        if (call) {
          call.end = ts || call.end;
          call.isError = part.is_error === true;
          call.entryId = String(parsed.uuid ?? call.entryId);
        }
      }
      if (hasResult) continue;
      const detail = firstLine(content.filter(isRecord));
      if (detail && !detail.startsWith('<system-reminder>'))
        turns.push({ ts, detail, entryId: String(parsed.uuid ?? '') });
      continue;
    }
    const ref = String(parsed.requestRef ?? message.id ?? parsed.uuid ?? '');
    if (!ref) continue;
    const start = starts.get(ref) ?? ts;
    const usage = claudeUsage(message.usage);
    const tokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
    const request = requests.get(ref) ?? {
      id: ref,
      start,
      end: ts,
      model: '',
      detail: '',
      tokens: 0,
      costUsd: 0,
      stopped: 'completed' as const,
      entryId: '',
      calls: new Map<string, ClaudeCall>(),
    };
    request.start = Math.min(request.start, start);
    request.end = Math.max(request.end, ts);
    if (message.model) request.model = String(message.model);
    // Claude repeats usage on every assistant row for one request; a row without it must not erase the count.
    if (tokens > 0) {
      request.tokens = tokens;
      request.costUsd = usdCost(usage, request.model || undefined).usd;
    }
    request.stopped = stopState(String(message.stop_reason ?? ''));
    request.entryId = String(parsed.uuid ?? request.entryId);
    const detail = firstLine(content.filter(isRecord));
    if (detail) request.detail = detail;
    for (const part of content) {
      if (!isRecord(part) || part.type !== 'tool_use') continue;
      const id = String(part.id ?? '');
      if (!id) continue;
      request.calls.set(id, {
        id,
        name: String(part.name ?? 'tool'),
        args: argSummary(part.input),
        start: ts,
        end: ts,
        isError: false,
        entryId: String(parsed.uuid ?? request.entryId),
      });
    }
    requests.set(ref, request);
  }

  const base = { model: '', provider: '', tokens: 0, costUsd: 0, isError: false };
  const spans: AgentTraceSpan[] = [];
  for (const turn of turns) {
    spans.push({
      ...base,
      id: turn.entryId || `turn-${turn.ts}`,
      kind: 'turn',
      label: 'Prompt',
      detail: turn.detail,
      start: turn.ts,
      end: turn.ts,
      tool: '',
      stopped: 'completed',
      entryId: turn.entryId,
    });
  }
  for (const request of requests.values()) {
    spans.push({
      ...base,
      id: request.id,
      kind: 'model',
      label: request.model || 'claude',
      detail: request.detail,
      start: request.start || request.end,
      end: request.end || request.start,
      model: request.model,
      provider: 'anthropic',
      tokens: request.tokens,
      costUsd: request.costUsd,
      stopped: request.stopped,
      tool: '',
      entryId: request.entryId,
    });
    for (const call of request.calls.values()) {
      spans.push({
        ...base,
        id: `${request.id}#${call.id}`,
        kind: 'tool',
        label: call.name,
        detail: call.args,
        start: call.start,
        end: call.end || call.start,
        tool: call.name,
        isError: call.isError,
        stopped: call.isError ? 'failed' : 'completed',
        entryId: call.entryId,
      });
    }
  }
  const trimmed = spans.length > limit ? spans.slice(-limit) : spans;
  const ordered = trimmed.toSorted((a, b) => a.start - b.start);
  const startedAt = ordered.length ? Math.min(...ordered.map((span) => span.start)) : 0;
  const endedAt = ordered.length ? Math.max(...ordered.map((span) => span.end)) : 0;
  return {
    sessionFile,
    project: fallbackProject,
    title,
    cwd: cwd || fallbackProject,
    startedAt,
    endedAt,
    tracks: [{ id: 'main', label: 'Main', parentId: null, spans: ordered }],
    markers: startedAt ? [{ id: 'session', ts: startedAt, kind: 'session', label: 'session started' }] : [],
    summary: summarizeTrace(ordered, startedAt, endedAt),
    toolStats: buildToolStats(ordered),
    truncated: spans.length > limit,
  };
}

/** A tool result names its call; the call can sit in any request, so search the request map. */
function findClaudeCall(requests: Map<string, ClaudeRequest>, id: string): ClaudeCall | undefined {
  for (const request of requests.values()) {
    const call = request.calls.get(id);
    if (call) return call;
  }
  return undefined;
}

/** One transcript as spans, tracks and markers: a model span runs `ts - duration` to `ts`. */
export function readSessionTrace(sessionFile: string, limit = TRACE_SPAN_LIMIT): AgentSessionTrace {
  // Either separator: a Windows host writes `<drive>\...\.omp\agent\sessions\<project>\<file>`.
  const project =
    sessionFile.split(/[/\\]sessions[/\\]/)[1]?.split(/[/\\]/)[0] ??
    sessionFile.split(/[/\\]projects[/\\]/)[1]?.split(/[/\\]/)[0] ??
    '';
  const empty: AgentSessionTrace = {
    sessionFile,
    project,
    title: '',
    cwd: project,
    startedAt: 0,
    endedAt: 0,
    tracks: [],
    markers: [],
    summary: emptyTraceSummary(),
    toolStats: [],
    truncated: false,
  };
  if (!sessionFile.endsWith('.jsonl') || !fs.existsSync(sessionFile)) return empty;

  let text: string;
  try {
    text = fs.readFileSync(sessionFile, 'utf8');
  } catch {
    return empty;
  }
  if (looksLikeCodexTranscript(text)) return readCodexTrace(sessionFile, text, project, limit);
  if (looksLikeClaudeTranscript(text)) return readClaudeTrace(sessionFile, text, project, limit);

  // Pass one: pull each line into the shape the spans are cut from.
  type Raw = {
    entryId: string;
    ts: number;
    role: string;
    tool: string;
    detail: string;
    model: string;
    provider: string;
    tokens: number;
    costUsd: number;
    durationMs: number | null;
    startAt: number | null;
    isError: boolean;
    stopped: AgentTraceSpan['stopped'];
    callId: string;
    calls: Array<{ id: string; name: string; args: string }>;
  };
  const raw: Raw[] = [];
  const markers: AgentTraceMarker[] = [];
  let title = '';
  let truncated = false;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const entryId = String(parsed.id ?? '');
    // The line's stamp is when the entry landed; the message's own stamp, a number, is when it began.
    const ts = Date.parse(String(parsed.timestamp ?? '')) || 0;
    const own = (parsed.message as { timestamp?: unknown } | undefined)?.timestamp;
    const startAt = typeof own === 'number' && Number.isFinite(own) ? own : null;
    if (parsed.type !== 'message') {
      const marker = markerFor(entryId, ts, parsed);
      if (marker) markers.push(marker);
      if (parsed.type === 'title' && typeof parsed.title === 'string') title = parsed.title;
      continue;
    }
    const message = (parsed.message ?? {}) as Record<string, unknown>;
    const content = Array.isArray(message.content) ? (message.content as Array<Record<string, unknown>>) : [];
    const usage = (message.usage ?? {}) as Record<string, unknown>;
    const cost = (usage.cost ?? {}) as Record<string, unknown>;
    raw.push({
      entryId,
      ts,
      role: String(message.role ?? ''),
      tool: String(message.toolName ?? ''),
      detail: firstLine(content),
      model: String(message.model ?? ''),
      provider: String(message.provider ?? ''),
      tokens: num(String(usage.totalTokens ?? 0)),
      costUsd: num(String(cost.total ?? 0)),
      durationMs: typeof message.duration === 'number' ? message.duration : null,
      startAt,
      isError: message.isError === true,
      stopped: stopState(String(message.stopReason ?? '')),
      callId: String(message.toolCallId ?? ''),
      calls: content
        .filter((part) => part.type === 'toolCall')
        .map((part) => ({
          id: String(part.id ?? ''),
          name: String(part.name ?? 'tool'),
          // The call's own arguments, one line: the reference names a tool call by what it was told to do.
          args: argSummary(part.arguments),
        })),
    });
  }

  // A tool result closes the call it names, so the call's span runs to it.
  const resultAt = new Map<string, Raw>();
  const callIds = new Set<string>();
  for (const row of raw) {
    for (const call of row.calls) if (call.id) callIds.add(call.id);
    if (row.role === 'toolResult' && row.callId && !resultAt.has(row.callId)) resultAt.set(row.callId, row);
  }

  const built: AgentTraceSpan[] = [];
  let turnOpen: AgentTraceSpan | null = null;
  for (const row of raw) {
    const base = {
      model: row.model,
      provider: row.provider,
      tokens: row.tokens,
      costUsd: row.costUsd,
      isError: row.isError,
      entryId: row.entryId,
    };
    if (row.role === 'assistant') {
      // A model call runs from its own start stamp to the line's stamp; the duration is the cross-check.
      const start =
        row.startAt !== null && row.startAt < row.ts
          ? row.startAt
          : row.durationMs && row.durationMs > 0
            ? row.ts - row.durationMs
            : row.ts;
      if (turnOpen) turnOpen.end = start;
      turnOpen = null;
      built.push({
        ...base,
        id: row.entryId || `model-${built.length}`,
        kind: 'model',
        label: row.model || 'assistant',
        detail: row.detail,
        start,
        end: row.ts,
        tool: '',
        stopped: row.stopped,
      });
      row.calls.forEach((call, index) => {
        const result = call.id ? resultAt.get(call.id) : undefined;
        const end = result ? Math.max(result.ts, row.ts) : row.ts;
        built.push({
          ...base,
          id: `${row.entryId}#${index}`,
          kind: 'tool',
          label: call.name,
          detail: call.args || result?.detail || '',
          start: row.ts,
          end,
          tool: call.name,
          isError: result ? result.isError : base.isError,
          stopped: 'completed',
          // The result line is its own entry, so the drawer reads the tool's own output rather than the turn's.
          entryId: result?.entryId || row.entryId,
        });
      });
      continue;
    }
    if (row.role === 'toolResult') {
      // A result whose call was compacted away still ran: draw it as a point.
      if (row.callId && callIds.has(row.callId)) continue;
      built.push({
        ...base,
        id: row.entryId || `tool-${built.length}`,
        kind: 'tool',
        label: row.tool || 'tool',
        detail: row.detail,
        start: row.ts,
        end: row.ts,
        tool: row.tool,
        stopped: 'completed',
      });
      continue;
    }
    if (row.role === 'user') {
      if (turnOpen) turnOpen.end = row.ts;
      turnOpen = {
        ...base,
        id: `turn-${built.length}`,
        kind: 'turn',
        label: 'Prompt',
        detail: row.detail,
        start: row.ts,
        end: row.ts,
        tool: '',
        stopped: 'completed',
      };
      built.push(turnOpen);
      continue;
    }
    built.push({
      ...base,
      id: row.entryId || `bg-${built.length}`,
      kind: 'background',
      label: row.role || 'system',
      detail: row.detail,
      start: row.ts,
      end: row.ts,
      tool: '',
      stopped: 'completed',
    });
  }

  const lastEnd = built.reduce((max, span) => Math.max(max, span.end), 0);
  if (turnOpen) turnOpen.end = Math.max(turnOpen.end, lastEnd);
  // A session longer than the cap keeps its newest spans: the opening minutes are the least useful.
  const spans = built.length > limit ? built.slice(-limit) : built;
  if (built.length > limit) truncated = true;
  spans.sort((a, b) => a.start - b.start);
  const startedAt = spans.length ? Math.min(...spans.map((span) => span.start)) : 0;
  const endedAt = spans.length ? Math.max(...spans.map((span) => span.end)) : 0;

  return {
    sessionFile,
    project,
    title,
    cwd: project,
    startedAt,
    endedAt,
    tracks: [{ id: 'main', label: 'Main', parentId: null, spans }],
    markers: markers.toSorted((a, b) => a.ts - b.ts),
    summary: summarizeTrace(spans, startedAt, endedAt),
    toolStats: buildToolStats(spans),
    truncated,
  };
}

/** Codex keeps its own event stream, so its trace comes from request, turn, and completed-tool events. */
function readCodexTrace(sessionFile: string, text: string, fallbackProject: string, limit: number): AgentSessionTrace {
  const parsed = parseCodexTranscript(text);
  const spans: AgentTraceSpan[] = [];
  const base = { model: parsed.model, provider: parsed.provider, tokens: 0, costUsd: 0, isError: false };
  for (const turn of parsed.turns) {
    spans.push({
      ...base,
      id: turn.id || `turn-${turn.startTs}`,
      kind: 'turn',
      label: 'Prompt',
      detail: turn.detail,
      start: turn.startTs,
      end: turn.endTs,
      tool: '',
      stopped: 'completed',
      entryId: turn.id,
    });
  }
  for (const request of parsed.requests) {
    const tokens = request.usage.input + request.usage.output + request.usage.cacheRead + request.usage.cacheWrite;
    const identity = codexModelIdentity(request.model, request.provider);
    const model = identity.model;
    spans.push({
      ...base,
      id: request.id,
      kind: 'model',
      label: request.model || parsed.model || 'codex',
      detail: request.status === 'completed' ? '' : (request.note ?? request.status),
      start: request.startTs || request.endTs,
      end: request.endTs || request.startTs,
      model,
      provider: identity.provider,
      tokens,
      costUsd: usdCost(request.usage, model).usd,
      isError: request.status === 'error',
      tool: '',
      stopped: request.status === 'error' ? 'failed' : request.status === 'aborted' ? 'aborted' : 'completed',
      entryId: request.id,
    });
  }
  for (const tool of parsed.tools) {
    spans.push({
      ...base,
      id: tool.id,
      kind: 'tool',
      label: tool.name,
      detail: tool.detail,
      start: tool.startTs,
      end: tool.endTs,
      tool: tool.name,
      isError: tool.isError,
      stopped: tool.isError ? 'failed' : 'completed',
      entryId: tool.id,
    });
  }
  spans.sort((a, b) => a.start - b.start);
  const truncated = spans.length > limit;
  const kept = truncated ? spans.slice(-limit) : spans;
  const startedAt = kept.length ? Math.min(...kept.map((span) => span.start)) : parsed.startedAt;
  const endedAt = kept.length ? Math.max(...kept.map((span) => span.end)) : parsed.endedAt;
  const project = parsed.cwd.split(/[/\\]/).filter(Boolean).at(-1) || fallbackProject;
  return {
    sessionFile,
    project,
    title: parsed.title || project,
    cwd: parsed.cwd || project,
    startedAt,
    endedAt,
    tracks: [{ id: 'main', label: 'Main', parentId: null, spans: kept }],
    markers: startedAt
      ? [{ id: `session-${startedAt}`, ts: startedAt, kind: 'session', label: 'session started' }]
      : [],
    summary: summarizeTrace(kept, startedAt, endedAt),
    toolStats: buildToolStats(kept),
    truncated,
  };
}

/** A non-message journal entry, when it marks a change worth a diamond on the timeline. */
function markerFor(entryId: string, ts: number, parsed: Record<string, unknown>): AgentTraceMarker | null {
  const kind = String(parsed.type ?? '');
  if (kind === 'model_change')
    return { id: entryId || `model-${ts}`, ts, kind: 'model', label: String(parsed.model ?? 'model') };
  if (kind === 'thinking_level_change') {
    return { id: entryId || `think-${ts}`, ts, kind: 'think', label: String(parsed.level ?? 'thinking') };
  }
  if (kind === 'session') return { id: entryId || `session-${ts}`, ts, kind: 'session', label: 'session started' };
  // Only the changes ride along: a session fires hundreds of events that would bury the diamonds.
  return null;
}

/** The empty summary, for a file that no longer reads. */
function emptyTraceSummary(): AgentTraceSummary {
  return {
    wallMs: 0,
    modelMs: 0,
    toolMs: 0,
    idleMs: 0,
    turns: 0,
    requests: 0,
    toolCalls: 0,
    agents: 0,
    totalTokens: 0,
    costUsd: 0,
  };
}

/** The nine figures: wall time split into model, tool, and idle, then the work counts. */
function summarizeTrace(spans: AgentTraceSpan[], startedAt: number, endedAt: number): AgentTraceSummary {
  const wallMs = endedAt > startedAt ? endedAt - startedAt : 0;
  let modelMs = 0;
  let toolMs = 0;
  let totalTokens = 0;
  let costUsd = 0;
  for (const span of spans) {
    const held = Math.max(0, span.end - span.start);
    if (span.kind === 'model') modelMs += held;
    if (span.kind === 'tool') toolMs += held;
    if (span.kind === 'model') totalTokens += span.tokens;
    if (span.kind === 'model') costUsd += span.costUsd;
  }
  return {
    wallMs,
    modelMs,
    toolMs,
    // Idle is what no span covered: wall time minus the time a model or a tool held.
    idleMs: Math.max(0, wallMs - modelMs - toolMs),
    turns: spans.filter((span) => span.kind === 'turn').length,
    requests: spans.filter((span) => span.kind === 'model').length,
    toolCalls: spans.filter((span) => span.kind === 'tool').length,
    agents: spans.filter((span) => span.kind === 'tool' && AGENT_TOOLS.has(span.tool)).length,
    totalTokens,
    costUsd,
  };
}

/** Per-tool duration totals, longest first. */
function buildToolStats(spans: AgentTraceSpan[]): AgentTraceToolStat[] {
  const byTool = new Map<string, number[]>();
  for (const span of spans) {
    if (span.kind !== 'tool') continue;
    const held = Math.max(0, span.end - span.start);
    const list = byTool.get(span.tool || 'tool') ?? [];
    list.push(held);
    byTool.set(span.tool || 'tool', list);
  }
  return [...byTool.entries()]
    .map(([tool, held]) => {
      const sorted = held.toSorted((a, b) => a - b);
      const totalMs = sorted.reduce((sum, value) => sum + value, 0);
      return {
        tool,
        calls: held.length,
        errors: spans.filter((span) => span.kind === 'tool' && (span.tool || 'tool') === tool && span.isError).length,
        totalMs,
        avgMs: totalMs / Math.max(1, sorted.length),
        maxMs: sorted[held.length - 1] ?? 0,
      };
    })
    .toSorted((a, b) => b.totalMs - a.totalMs);
}

/** The agent settings in force when a request ran, read from the journal's change entries. */

/** The payload a request with no readable entry returns, so the route always answers with one shape. */
export function emptyRequestEntry(): { entry: unknown; output: unknown; messageRole: string; agent: JournalAgent } {
  return {
    entry: null,
    output: null,
    messageRole: '',
    agent: { model: null, thinkingLevel: null, mode: null, fallback: null },
  };
}

function codexRequestEntry(
  text: string,
  entryId: string,
): { entry: unknown; output: unknown; messageRole: string; agent: JournalAgent } | null {
  if (!looksLikeCodexTranscript(text)) return null;
  const parsed = parseCodexTranscript(text);
  const assistants: Array<{ ts: number; message: Record<string, unknown> }> = [];
  const tokens: Array<{ ts: number; id: string; row: Record<string, unknown> }> = [];
  let direct: Record<string, unknown> | null = null;
  let directPriority = -1;
  let model = '';
  let lastTotal = '';
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const payload = row.payload && typeof row.payload === 'object' ? (row.payload as Record<string, unknown>) : {};
    const ts = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : 0;
    const type = String(row.type ?? '');
    if (type === 'turn_context' && typeof payload.model === 'string') model = payload.model;
    const payloadType = String(payload.type ?? '');
    const callId = String(payload.call_id ?? '');
    const rowId = String(payload.id ?? row.id ?? '');
    const item = payload.item && typeof payload.item === 'object' ? (payload.item as Record<string, unknown>) : {};
    const itemId = String(item.id ?? '');
    if (callId === entryId || rowId === entryId || itemId === entryId || String(payload.turn_id ?? '') === entryId) {
      const priority = payloadType === 'item_completed' ? 3 : type === 'token_usage_record' ? 2 : 1;
      if (priority >= directPriority) {
        direct = row;
        directPriority = priority;
      }
    }
    if (
      type === 'response_item' &&
      payloadType === 'message' &&
      String(payload.role) === 'assistant' &&
      Number.isFinite(ts)
    ) {
      assistants.push({ ts, message: payload });
    }
    if (type === 'event_msg' && payloadType === 'item_completed') {
      const completedItem =
        payload.item && typeof payload.item === 'object' ? (payload.item as Record<string, unknown>) : {};
      if (String(completedItem.type) === 'AgentMessage' && Number.isFinite(ts))
        assistants.push({ ts, message: completedItem });
    }
    const total = payloadType === 'token_count' ? codexTotalKey(payload) : '';
    const repeated = total !== '' && total === lastTotal;
    if (total !== '') lastTotal = total;
    if (!repeated && (type === 'token_usage_record' || payloadType === 'token_count') && Number.isFinite(ts)) {
      tokens.push({ ts, id: String(payload.response_id ?? ''), row });
    }
  }
  const index =
    parsed.requests.findIndex((request) => request.id === entryId) >= 0
      ? parsed.requests.findIndex((request) => request.id === entryId)
      : parsed.requests.findIndex((request) => `codex-${request.endTs}` === entryId);
  const request = index >= 0 ? parsed.requests[index] : undefined;
  if (!request) {
    if (!direct) return null;
    const payload =
      direct.payload && typeof direct.payload === 'object' ? (direct.payload as Record<string, unknown>) : direct;
    const item = payload.item && typeof payload.item === 'object' ? (payload.item as Record<string, unknown>) : {};
    const output = Object.keys(item).length > 0 ? item : payload;
    return {
      entry: direct,
      output,
      messageRole: String(output.role ?? output.type ?? ''),
      agent: { model: model || null, thinkingLevel: null, mode: 'codex', fallback: null },
    };
  }
  const token =
    tokens.find((candidate) => candidate.id === entryId) ??
    tokens.find((candidate) => Math.abs(candidate.ts - request.endTs) < 2) ??
    tokens[index];
  const previousEnd = index > 0 ? parsed.requests[index - 1]!.endTs : 0;
  const message =
    assistants.filter((candidate) => candidate.ts <= request.endTs + 2 && candidate.ts >= previousEnd).at(-1) ??
    assistants.filter((candidate) => candidate.ts <= request.endTs + 2).at(-1);
  const usage = {
    input: request.usage.input,
    output: request.usage.output,
    cacheRead: request.usage.cacheRead,
    cacheWrite: request.usage.cacheWrite,
    totalTokens: request.usage.input + request.usage.output + request.usage.cacheRead + request.usage.cacheWrite,
  };
  const output = message
    ? {
        ...message.message,
        role: 'assistant',
        api: 'responses',
        model: request.model,
        provider: request.provider,
        usage,
        stopReason: request.status,
      }
    : {
        role: 'assistant',
        api: 'responses',
        model: request.model,
        provider: request.provider,
        usage,
        stopReason: request.status,
        content: [],
      };
  return {
    entry: token?.row ?? { id: request.id, model: request.model, provider: request.provider, usage },
    output,
    messageRole: 'assistant',
    agent: { model: request.model || null, thinkingLevel: null, mode: 'codex', fallback: null },
  };
}

/** One request's journal payload; empty when the entry journals nothing or its session is gone. */
export function readAgentRequestEntry(
  sessionFile: string,
  entryId: string,
): { entry: unknown; output: unknown; messageRole: string; agent: JournalAgent } {
  const empty = emptyRequestEntry();
  // DeepSeek Harness keeps a zstd transcript; its entry id lives on the assistant message, not the line.
  const packed = sessionFile.endsWith('.zstd');
  if (!entryId || (!sessionFile.endsWith('.jsonl') && !packed) || !fs.existsSync(sessionFile)) return empty;
  const text = packed
    ? readSessionText(sessionFile)
    : (() => {
        try {
          return fs.readFileSync(sessionFile, 'utf8');
        } catch {
          return null;
        }
      })();
  if (text === null) return empty;
  const codex = codexRequestEntry(text, entryId);
  if (codex) return codex;
  const agent = { ...empty.agent };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const dshMessage = (parsed.data as { message?: Record<string, unknown> } | undefined)?.message;
    const dshModel = (parsed.data as { model?: unknown } | undefined)?.model;
    if (parsed.type === 'model/selection' && typeof dshModel === 'string') {
      agent.model = dshModel;
      continue;
    }
    const id = String(dshMessage?.id ?? parsed.id ?? parsed.uuid ?? '');
    if (id !== entryId) {
      // A change entry updates the state every later request sees.
      if (parsed.type === 'model_change') {
        agent.model = String(parsed.model ?? '') || null;
        agent.fallback = parsed.resolvedModelIsFallback === true;
      } else if (parsed.type === 'thinking_level_change') {
        agent.thinkingLevel = String(parsed.thinkingLevel ?? '') || null;
      } else if (parsed.type === 'mode_change') {
        agent.mode = String(parsed.mode ?? '') || null;
      }
      continue;
    }
    // The DSH message sits under `data`, so the drawer's payload shows it rather than the envelope.
    const message = (parsed.message ?? (parsed.data as { message?: unknown } | undefined)?.message ?? null) as Record<
      string,
      unknown
    > | null;
    // Claude Code speaks the Anthropic messages API and names the turn by `uuid`; its entry carries both.
    const output = message && parsed.type === 'assistant' ? { api: 'anthropic-messages', ...message } : message;
    return {
      entry: parsed,
      output,
      messageRole: output ? String(output.role ?? '') : '',
      agent,
    };
  }
  return empty;
}

/** Reads the usage store; the caller runs `syncUsageDb`, so a poll never pays for a sync it did not start. */
export function readAgentStats(
  range: RangeKey = '24h',
  view: AgentView = 'all',
  now = Date.now(),
  offset = 0,
): AgentStats {
  const span = RANGE_MS[range];
  const cutoff = span > 0 ? now - span : 0;
  const parts = new Set(VIEW_PARTS[view]);
  const stats = emptyAgentStats(range);
  stats.cutoff = cutoff;

  const db = statsDbPath();
  if (!fs.existsSync(db)) {
    if (parts.has('windows')) Object.assign(stats, computeWindows(readWindowSamples(cutoff), new Map()));
    return stats;
  }
  const session = sqliteReadSession(db);
  const read: SqlRead = (sql) => session.read(sql);
  try {
    const cols = tableColumns(db, 'messages', read);
    if (cols.size === 0) {
      if (parts.has('windows')) Object.assign(stats, computeWindows(readWindowSamples(cutoff), new Map()));
      return stats;
    }

    // A reset hides the rows before it from every usage figure. Quota windows and rtk are their own stores and keep the range.
    const reset = resetAt(db, read);
    const since = Math.max(cutoff, reset);
    // The bucket width depends on the span, so the bounds come first.
    const bounds = readBlocks(
      db,
      [
        [
          'bounds',
          `SELECT MIN(${COL.timestamp}), MAX(${COL.timestamp}) FROM ${SOURCE} ${rangeWhere(since, COL.timestamp)}`,
        ],
      ],
      read,
    );
    const [firstTs, lastTs] = bounds.get('bounds')?.[0] ?? [];
    stats.bucketMs = bucketSize(range, numOrNull(firstTs), numOrNull(lastTs));

    Object.assign(
      stats,
      readStatsDb(db, since, stats.bucketMs, parts, offset, cols.has('cwd'), reset, read),
    );
    if (parts.has('seriesByProvider')) stats.seriesByProvider = readProviderSeries(db, since, stats.bucketMs, read);
    if (parts.has('modelSeries')) stats.modelSeries = readModelSeries(db, since, stats.bucketMs, read);
    if (parts.has('modelPerformance')) stats.modelPerformance = readModelPerformance(db, since, stats.bucketMs, read);
    if (parts.has('tools')) {
      Object.assign(stats, readToolSeries(db, since, stats.bucketMs, read));
      // rtk's own database is second, so a Tools page never fails on it.
      stats.rtk = readRtk(cutoff);
    }
    if (stats.byModel.length > 0) stats.topModels = stats.byModel.slice(0, 12);
    if (parts.has('providerHourly')) stats.providerHourly = readProviderHourly(db, since, read);
    if (parts.has('recent')) stats.requestStats = computeRequestStats(stats.recent, stats.overall);
    if (parts.has('windows')) {
      Object.assign(stats, computeWindows(readWindowSamples(cutoff), readProviderTokens(db, cutoff, read)));
    }
    stats.available = true;
    return stats;
  } finally {
    session.close();
  }
}
