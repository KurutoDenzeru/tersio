// Pure helpers for the agentic A/B benchmark: omp session JSONL in, per-run metrics and a Markdown table out. No I/O.
import { isRecord } from '../../extensions/shared/utils.ts';

export const CONDITIONS = ['base', 'tersio', 'tersio-ultra', 'tersio-full', 'tersio-lite', 'tersio-off', 'tersio-nohr'] as const;
/** base: omp without Tersio. tersio: the live setup. tersio-ultra / tersio-full / tersio-lite / tersio-off: the same with Caveman and Ponytail at ultra / full / lite / off; tersio-nohr: with Headroom off. */
export type Condition = (typeof CONDITIONS)[number];

/** One results.jsonl line, the shape run.sh appends; the aggregate reads the same records. */
export interface RunRecord {
  cond: Condition;
  label: string;
  secs: number;
  pass: 'pass' | 'fail';
  testsEdited: 0 | 1;
  /** omp's exit status; null when a signal ended it. */
  exit: number | null;
}

/** Totals for one omp session file. */
export interface SessionMetrics {
  model: string | null;
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
  toolCalls: number;
  bashCalls: number;
  toolChars: number;
}

/** A measured run: its record, its main session, and what its advisor sub-sessions cost. */
export interface RunResult extends RunRecord, SessionMetrics {
  advisorCost: number;
}

export interface PlanStep {
  cond: Condition;
  label: string;
}

export interface Summary {
  model: string | null;
  counted: Record<Condition, RunResult[]>;
  spent: number;
  advisorSpent: number;
  /** Labels in results.jsonl whose folder holds no session file. */
  skipped: string[];
}

interface Metric {
  name: string;
  value: (run: RunResult) => number;
  format: (value: number) => string;
}

interface Tally {
  name: string;
  hit: (run: RunResult) => boolean;
}

const TOKEN_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'] as const;

const count = (value: number): string => value.toLocaleString('en-US', { maximumFractionDigits: 1 });

const cell = (value: number | null, format: (value: number) => string): string =>
  value === null || Number.isNaN(value) ? 'n/a' : format(value);

const row = (...cells: string[]): string => `| ${cells.join(' | ')} |`;

const METRICS: Metric[] = [
  { name: 'turns', value: (run) => run.turns, format: count },
  { name: 'input tokens', value: (run) => run.input, format: count },
  { name: 'output tokens', value: (run) => run.output, format: count },
  { name: 'cache read tokens', value: (run) => run.cacheRead, format: count },
  { name: 'cache write tokens', value: (run) => run.cacheWrite, format: count },
  { name: 'total tokens', value: (run) => run.totalTokens, format: count },
  { name: 'cost', value: (run) => run.cost + run.advisorCost, format: (value) => `$${value.toFixed(3)}` },
  { name: 'wall seconds', value: (run) => run.secs, format: count },
  { name: 'tool calls', value: (run) => run.toolCalls, format: count },
  { name: 'bash calls', value: (run) => run.bashCalls, format: count },
  { name: 'tool output chars', value: (run) => run.toolChars, format: count },
];

const TALLIES: Tally[] = [
  { name: 'target test green', hit: (run) => run.pass === 'pass' },
  { name: 'runs that edited a test file', hit: (run) => run.testsEdited === 1 },
  { name: 'omp exited non-zero', hit: (run) => run.exit !== 0 },
];

/** Sums one omp session. A line that does not parse is skipped: omp killed at max time leaves a truncated last one. */
export function parseSession(jsonl: string): SessionMetrics {
  const metrics: SessionMetrics = {
    model: null,
    turns: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: 0,
    toolCalls: 0,
    bashCalls: 0,
    toolChars: 0,
  };
  for (const line of jsonl.split('\n')) {
    const entry = parseLine(line);
    if (!entry) continue;
    if (
      entry.type === 'custom' &&
      entry.customType === 'tool_execution_start' &&
      isRecord(entry.data) &&
      entry.data.toolName === 'bash'
    ) {
      metrics.bashCalls += 1;
    }
    if (entry.type !== 'message' || !isRecord(entry.message)) continue;
    if (entry.message.role === 'assistant') addAssistant(metrics, entry.message);
    if (entry.message.role === 'toolResult') addToolResult(metrics, entry.message);
  }
  return metrics;
}

function addAssistant(metrics: SessionMetrics, message: Record<string, unknown>): void {
  metrics.turns += 1;
  if (metrics.model === null && typeof message.model === 'string') metrics.model = message.model;
  const usage: Record<string, unknown> = isRecord(message.usage) ? message.usage : {};
  const cost: Record<string, unknown> = isRecord(usage.cost) ? usage.cost : {};
  for (const key of TOKEN_KEYS) {
    const value = usage[key];
    if (typeof value === 'number') metrics[key] += value;
  }
  if (typeof cost.total === 'number') metrics.cost += cost.total;
}

function addToolResult(metrics: SessionMetrics, message: Record<string, unknown>): void {
  metrics.toolCalls += 1;
  const blocks: unknown[] = Array.isArray(message.content) ? message.content : [];
  for (const block of blocks) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      metrics.toolChars += block.text.length;
    }
  }
}

/** The JSONL line as an object, or null when it does not parse to one. */
function parseLine(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function isRunRecord(value: unknown): value is RunRecord {
  return (
    isRecord(value) &&
    CONDITIONS.some((cond) => cond === value.cond) &&
    typeof value.label === 'string' &&
    typeof value.secs === 'number' &&
    (value.pass === 'pass' || value.pass === 'fail') &&
    (value.testsEdited === 0 || value.testsEdited === 1) &&
    (typeof value.exit === 'number' || value.exit === null)
  );
}

/** results.jsonl lines. A malformed line throws: skipping one would silently move the medians. */
export function parseRecords(text: string): RunRecord[] {
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const value: unknown = JSON.parse(line);
      if (!isRunRecord(value)) throw new Error(`results.jsonl: not a run record: ${line}`);
      return value;
    });
}

/** Warm-ups prime the caches. They are paid for, but they stay out of the medians. */
export function isWarmup(label: string): boolean {
  return label.startsWith('warm-');
}

/** Warm-ups first, then n measured rounds. Each round rotates the order by one place, so order effects cancel. */
export function planRuns(n: number, conds: readonly Condition[] = ['base', 'tersio']): PlanStep[] {
  // A repeated arm would share labels, and so session folders, and be counted twice.
  if (new Set(conds).size !== conds.length) throw new Error('--conditions must not contain duplicates');
  const steps: PlanStep[] = conds.map((cond) => ({ cond, label: `warm-${cond}` }));
  for (let i = 1; i <= n; i += 1) {
    const shift = (i - 1) % conds.length;
    const round = [...conds.slice(shift), ...conds.slice(0, shift)];
    steps.push(...round.map((cond) => ({ cond, label: `${cond}-${i}` })));
  }
  return steps;
}

/** The mean of the two middle values for an even count; NaN when there are none. */
export function median(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Percent change from base to other; null when base is zero or either side is not finite. */
export function deltaPct(base: number, other: number): number | null {
  const delta = ((other - base) / base) * 100;
  return Number.isFinite(delta) ? delta : null;
}

/** Medians and tallies use the measured runs only. Spend covers every run, warm-ups and advisors included. `skipped` names runs with no session file. */
export function summarize(runs: readonly RunResult[], skipped: readonly string[] = []): Summary {
  const measured = runs.filter((run) => !isWarmup(run.label));
  return {
    model: runs.find((run) => run.model !== null)?.model ?? null,
    counted: Object.fromEntries(CONDITIONS.map((cond) => [cond, measured.filter((run) => run.cond === cond)])) as Record<
      Condition,
      RunResult[]
    >,
    spent: runs.reduce((total, run) => total + run.cost + run.advisorCost, 0),
    advisorSpent: runs.reduce((total, run) => total + run.advisorCost, 0),
    skipped: [...skipped],
  };
}

/** The A/B table: a median per condition that ran, with each one's change from base, then the test outcomes. */
export function renderMarkdown(summary: Summary): string {
  const conds = CONDITIONS.filter((cond) => summary.counted[cond].length > 0);
  const others = conds.filter((cond) => cond !== 'base');
  const { counted } = summary;
  const lines = [
    `Model: ${summary.model ?? 'n/a'}. Counted runs: ${conds.map((cond) => `${cond} ${counted[cond].length}`).join(', ')}; warm-ups are not counted in the medians.`,
    `Spend: $${summary.spent.toFixed(3)} across all runs, warm-ups included; $${summary.advisorSpent.toFixed(3)} of it advisor sub-sessions. Table rows are main sessions only, except cost, which adds the advisor sub-sessions.`,
    ...(summary.skipped.length > 0
      ? [`Skipped ${summary.skipped.length} run${summary.skipped.length === 1 ? '' : 's'} with no session file: ${summary.skipped.join(', ')}.`]
      : []),
    '',
    row('Median', ...conds, ...others.map((cond) => `Δ base->${cond}`)),
    row('---', ...conds.map(() => '---'), ...others.map(() => '---')),
  ];
  for (const metric of METRICS) {
    const medians = new Map(conds.map((cond) => [cond, median(counted[cond].map(metric.value))]));
    const base = medians.get('base') ?? Number.NaN;
    lines.push(
      row(
        metric.name,
        ...conds.map((cond) => cell(medians.get(cond) ?? null, metric.format)),
        ...others.map((cond) =>
          cell(deltaPct(base, medians.get(cond) ?? Number.NaN), (value) => `${value >= 0 ? '+' : ''}${value.toFixed(1)}%`),
        ),
      ),
    );
  }
  for (const tally of TALLIES) {
    lines.push(
      row(tally.name, ...conds.map((cond) => `${counted[cond].filter(tally.hit).length}/${counted[cond].length}`), ...others.map(() => '')),
    );
  }
  return lines.join('\n');
}
