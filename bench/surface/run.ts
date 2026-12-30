// Prose and code surfaces: the fixed prompts from docs/BENCHMARK.md, one omp process per turn, a gate per reply.
// Spends real model quota, so a run needs --yes. `--aggregate <dir>` re-reads a finished run and spends nothing.
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { ALL_OFF, presetChanges, tersioHomeFor, type HomeChanges } from '../homes.ts';
import { CONTROL_PREFIX, median, parseReply, passes, PROMPTS, type Prompt, type Surface } from './metrics.ts';

const HELP = `bun bench/surface/run.ts --surface prose|code --runs 5 --yes [--prompts P1,P2] [--max-time 2m] [--out DIR]
bun bench/surface/run.ts --aggregate DIR    re-print the table from a finished folder, no omp

Host: omp only, one fresh omp -p --tools=read process per turn. Every condition is a TERSIO_HOME copy of
your settings with the condition's changes; your real settings stay untouched.
Conditions: base, control (the prompt "Answer concisely."), the mode levels, and the Combo presets.
Each case runs the fixed prompts N times and reports the median reply tokens, the median session tokens,
and the gate pass count.`;

/** Conditions per surface, each with the scratch-home changes. Prose covers Caveman, Combo and pstack; code covers Ponytail. */
const CONDITIONS: Record<Surface, Record<string, HomeChanges>> = {
  prose: {
    base: ALL_OFF,
    control: ALL_OFF,
    'caveman-lite': { ...ALL_OFF, cavemanDefault: 'lite' },
    'caveman-full': { ...ALL_OFF, cavemanDefault: 'full' },
    'caveman-ultra': { ...ALL_OFF, cavemanDefault: 'ultra' },
    'caveman-megacave-lite': { ...ALL_OFF, cavemanDefault: 'megacave-lite' },
    'caveman-megacave-full': { ...ALL_OFF, cavemanDefault: 'megacave-full' },
    'caveman-megacave-ultra': { ...ALL_OFF, cavemanDefault: 'megacave-ultra' },
    'combo-lite': presetChanges('lite', []),
    'combo-balanced': presetChanges('balanced', []),
    'combo-max': presetChanges('max', []),
    pstack: { ...ALL_OFF, pstackDefault: 'on' },
    'combo-lite-ps': presetChanges('lite', ['ps']),
    'combo-balanced-ps': presetChanges('balanced', ['ps']),
    'combo-max-ps': presetChanges('max', ['ps']),
  },
  code: {
    base: ALL_OFF,
    'ponytail-lite': { ...ALL_OFF, ponytailDefault: 'lite' },
    'ponytail-full': { ...ALL_OFF, ponytailDefault: 'full' },
    'ponytail-ultra': { ...ALL_OFF, ponytailDefault: 'ultra' },
  },
};

interface SurfaceRecord {
  surface: Surface;
  cond: string;
  prompt: string;
  run: number;
  secs: number;
  replyTokens: number;
  totalTokens: number;
  gate: 'pass' | 'fail';
  exit: number | null;
}

function sh(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env, timeoutMs = 0) {
  return spawnSync(cmd, args, { cwd, env, encoding: 'utf8', timeout: timeoutMs || undefined });
}

function primarySession(dir: string): string | null {
  const r = sh('ls', [dir], dir);
  const name = (r.stdout ?? '').split('\n').find((entry) => entry.endsWith('.jsonl'));
  return name ? readFileSync(path.join(dir, name), 'utf8') : null;
}

function runOne(surface: Surface, cond: string, prompt: Prompt, run: number, ctx: { home: string; out: string; maxTime: string; model?: string }): void {
  const dir = path.join(ctx.out, surface, cond, `${prompt.id}-${run}`);
  mkdirSync(dir, { recursive: true });
  // An empty working directory: a code prompt can write files, and the repository must stay untouched.
  const cwd = path.join(ctx.out, '.cwd');
  mkdirSync(cwd, { recursive: true });
  const text = cond === 'control' ? `${CONTROL_PREFIX}${prompt.text}` : prompt.text;
  const args = ['-p', '--tools=read', '--max-time', ctx.maxTime, '--session-dir', dir, ...(ctx.model ? ['--model', ctx.model] : []), text];
  const started = Date.now();
  const result = sh('omp', args, cwd, { ...process.env, TERSIO_HOME: ctx.home });
  writeFileSync(path.join(dir, 'stdout.txt'), result.stdout ?? '');
  writeFileSync(path.join(dir, 'stderr.txt'), result.stderr ?? '');
  const session = primarySession(dir);
  const reply = session === null ? { model: null, replyTokens: 0, totalTokens: 0, text: '' } : parseReply(session);
  const record: SurfaceRecord = {
    surface,
    cond,
    prompt: prompt.id,
    run,
    secs: Math.round((Date.now() - started) / 1000),
    replyTokens: reply.replyTokens,
    totalTokens: reply.totalTokens,
    gate: session !== null && passes(surface, prompt, reply.text) ? 'pass' : 'fail',
    exit: result.status,
  };
  appendFileSync(path.join(ctx.out, 'results.jsonl'), `${JSON.stringify(record)}\n`);
  console.log(`${surface} ${cond} ${prompt.id}-${run}: ${record.secs}s ${record.replyTokens} reply ${record.gate}`);
}

function aggregate(out: string): string {
  const records = readFileSync(path.join(out, 'results.jsonl'), 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      try {
        return JSON.parse(line) as SurfaceRecord;
      } catch {
        throw new Error(`results.jsonl: not a surface record: ${line}`);
      }
    });
  const lines: string[] = [];
  for (const surface of ['prose', 'code'] as const) {
    const rows = records.filter((record) => record.surface === surface);
    if (rows.length === 0) continue;
    const conds = [...new Set(rows.map((record) => record.cond))];
    const baseReply = median(rows.filter((r) => r.cond === 'base').map((r) => r.replyTokens));
    const baseTotal = median(rows.filter((r) => r.cond === 'base').map((r) => r.totalTokens));
    lines.push(`## ${surface === 'prose' ? 'Prose' : 'Code'}`, '', '| Case | Reply median | Δ Tokens | Δ% | Total median | Δ Net | Quality |', '|---|---:|---:|---:|---:|---:|---:|');
    for (const cond of conds) {
      const own = rows.filter((record) => record.cond === cond);
      const reply = median(own.map((r) => r.replyTokens));
      const total = median(own.map((r) => r.totalTokens));
      const delta = reply - baseReply;
      const pct = baseReply === 0 ? Number.NaN : (delta / baseReply) * 100;
      const passed = own.filter((r) => r.gate === 'pass').length;
      lines.push(
        `| ${cond} | ${reply} | ${cond === 'base' ? 0 : delta} | ${cond === 'base' ? '0%' : `${Number.isNaN(pct) ? 'n/a' : `${pct.toFixed(1)}%`}`} | ${total} | ${cond === 'base' ? 0 : total - baseTotal} | ${passed}/${own.length} |`,
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      surface: { type: 'string', default: 'prose' },
      runs: { type: 'string', default: '5' },
      prompts: { type: 'string' },
      'max-time': { type: 'string', default: '2m' },
      model: { type: 'string' },
      out: { type: 'string' },
      aggregate: { type: 'string' },
      yes: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) return void console.log(HELP);
  if (values.aggregate) return void console.log(aggregate(path.resolve(values.aggregate)));
  const surfaces = (values.surface === 'both' ? ['prose', 'code'] : [values.surface]) as Surface[];
  for (const surface of surfaces) {
    if (!(surface in CONDITIONS)) throw new Error(`--surface: unknown "${surface}"; known: prose, code, both`);
  }
  const runs = Number(values.runs);
  if (!Number.isInteger(runs) || runs < 1) throw new Error('--runs must be a positive integer');
  const wanted = values.prompts?.split(',').map((id) => id.trim());
  const plan: Array<{ surface: Surface; cond: string; prompt: Prompt; run: number }> = [];
  for (const surface of surfaces) {
    const prompts = PROMPTS[surface].filter((prompt) => !wanted || wanted.includes(prompt.id));
    if (prompts.length === 0) throw new Error(`--prompts: no prompt of the ${surface} surface matches`);
    for (const cond of Object.keys(CONDITIONS[surface])) {
      for (const prompt of prompts) for (let run = 1; run <= runs; run += 1) plan.push({ surface, cond, prompt, run });
    }
  }
  console.log(`Plan: ${plan.length} omp turns. Each spends real quota.`);
  if (values['dry-run']) return;
  if (!values.yes) throw new Error('Refusing to spend quota without --yes');
  const cache = path.join(os.homedir(), '.cache', 'tersio-bench');
  const out = path.resolve(values.out ?? path.join(cache, `surface-${new Date().toISOString().replace(/[:.]/g, '-')}`));
  const work = path.join(cache, `surface-work-${path.basename(out)}`);
  mkdirSync(out, { recursive: true });
  const lock = path.join(out, '.lock');
  try {
    writeFileSync(lock, String(process.pid), { flag: 'wx' });
  } catch {
    throw new Error(`${out} is in use by another run; pass a new --out`);
  }
  try {
    mkdirSync(work, { recursive: true });
    const homes = new Map<string, string>();
    for (const surface of surfaces) {
      for (const [cond, changes] of Object.entries(CONDITIONS[surface])) {
        const key = `${surface}-${cond}`;
        homes.set(key, tersioHomeFor(work, key, changes));
      }
    }
    for (const step of plan) {
      const home = homes.get(`${step.surface}-${step.cond}`);
      if (!home) throw new Error(`no scratch home for ${step.surface} ${step.cond}`);
      runOne(step.surface, step.cond, step.prompt, step.run, { home, out, maxTime: values['max-time'], model: values.model });
    }
    const table = aggregate(out);
    writeFileSync(path.join(out, 'summary.md'), `${table}\n`);
    console.log(`\n${table}\nRaw runs: ${out}`);
  } finally {
    rmSync(lock, { force: true });
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
