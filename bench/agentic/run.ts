// Agentic A/B for omp: the same task with Tersio on and off, on a throwaway clone of this repo with one injected bug.
// Spends real model quota, so a run needs --yes. `--aggregate <dir>` re-reads a finished run and spends nothing.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, appendFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { tersioSettingsFile } from '../../extensions/shared/plugin-settings.ts';
import { tersioHome } from '../../extensions/shared/utils.ts';
import { CONDITIONS, parseRecords, parseSession, planRuns, renderMarkdown, summarize } from './metrics.ts';
import type { Condition, RunRecord, RunResult } from './metrics.ts';

const HELP = `bun bench/agentic/run.ts [--runs N] [--conditions base,tersio] [--prompt TEXT] [--max-time 10m] [--out DIR] --yes
bun bench/agentic/run.ts --dry-run          print the plan, start nothing
bun bench/agentic/run.ts --aggregate DIR    re-aggregate a finished run, no omp

Host: omp only. base = omp --no-extensions with every MCP server except tersio; tersio = omp as installed.
tersio-ultra / tersio-full / tersio-lite / tersio-off = tersio with Caveman and Ponytail at ultra / full / lite / off; tersio-nohr = tersio with Headroom off.
Each is a TERSIO_HOME copy of your settings with those defaults changed.
All use your own agent dir and login.
Each condition gets one discarded warm-up, then N measured runs, alternating order. Default task: fix the injected rtk-rewrite bug.`;

const DEFAULT_PROMPT =
  'Run `bun run test test/extensions/rtk`. One test fails. Fix the bug in the source file; do not edit any test. Stop when the run is green.';
const TARGET_TEST = 'test/extensions/rtk';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function sh(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env, timeoutMs = 0) {
  return spawnSync(cmd, args, { cwd, env, encoding: 'utf8', timeout: timeoutMs || undefined });
}

function must(cmd: string, args: string[], cwd: string): void {
  const r = sh(cmd, args, cwd);
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${r.error?.message ?? (r.stderr || r.stdout).trim()}`);
}

/** A clone of this repo with `case 3:` removed from rtk-rewrite.ts: the rtk tests then report exactly one failure. Returns the bug commit, which every run resets to. */
function prepareFixture(work: string): { fixture: string; sha: string } {
  const fixture = path.join(work, 'fixture');
  rmSync(fixture, { recursive: true, force: true });
  must('git', ['clone', '--quiet', '--no-hardlinks', repoRoot, fixture], work);
  symlinkSync(path.join(repoRoot, 'node_modules'), path.join(fixture, 'node_modules'));
  const file = path.join(fixture, 'extensions/shared/rtk-rewrite.ts');
  const source = readFileSync(file, 'utf8');
  const bugged = source.replace('    case 0:\n    case 3:\n', '    case 0:\n');
  if (bugged === source) throw new Error('bug injection found no `case 3:` in rtk-rewrite.ts; update bench/agentic/run.ts');
  writeFileSync(file, bugged);
  must('git', ['-c', 'user.email=bench@local', '-c', 'user.name=bench', 'commit', '-qam', 'bench: inject bug'], fixture);
  const sha = sh('git', ['rev-parse', 'HEAD'], fixture).stdout.trim();
  const failing = sh('bun', ['run', 'test', TARGET_TEST], fixture);
  if (failing.status === 0) throw new Error('fixture is green: the injected bug is not caught by the target test');
  sh('bun', [path.join(repoRoot, 'tersio.ts'), 'codegraph', 'init'], fixture);
  return { fixture, sha };
}

/** Every MCP server in the omp agent dir except Tersio's, for `--only-mcp`. A copied agent.db was signed out in testing, so no login is copied. */
function baseMcpServers(): string {
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), '.omp', 'agent');
  const file = path.join(agentDir, 'mcp.json');
  const config = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { mcpServers?: Record<string, unknown> }) : {};
  const names = Object.keys(config.mcpServers ?? {}).filter((name) => name !== 'tersio');
  // An unknown name loads no server at all.
  return names.length > 0 ? names.join(',') : 'none';
}

function sessionFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => path.join(dir, name));
}

/** One run directory: the top-level jsonl is the main session, every deeper one an advisor or sub-session. */
function readRun(record: RunRecord, dir: string): RunResult | null {
  const files = sessionFiles(dir);
  const primary = files.find((file) => path.dirname(file) === dir);
  if (!primary) return null;
  const advisorCost = files
    .filter((file) => file !== primary)
    .reduce((total, file) => total + parseSession(readFileSync(file, 'utf8')).cost, 0);
  return { ...record, ...parseSession(readFileSync(primary, 'utf8')), advisorCost };
}

function aggregate(out: string): string {
  const records = parseRecords(readFileSync(path.join(out, 'results.jsonl'), 'utf8'));
  const runs: RunResult[] = [];
  const skipped: string[] = [];
  for (const record of records) {
    const run = readRun(record, path.join(out, record.label));
    if (run) runs.push(run);
    else skipped.push(record.label);
  }
  return renderMarkdown(summarize(runs, skipped));
}

// comboDefault 'off' applies no preset, so the explicit levels hold; RTK and Headroom stay on (checked with a probe run).
const CONDITION_DEFAULTS: Partial<Record<Condition, Record<string, string>>> = {
  'tersio-ultra': { cavemanDefault: 'ultra', ponytailDefault: 'ultra', comboDefault: 'off' },
  'tersio-full': { cavemanDefault: 'full', ponytailDefault: 'full', comboDefault: 'off' },
  'tersio-lite': { cavemanDefault: 'lite', ponytailDefault: 'lite', comboDefault: 'off' },
  'tersio-off': { cavemanDefault: 'off', ponytailDefault: 'off', comboDefault: 'off' },
  'tersio-nohr': { headroomDefault: 'off' },
};

/** Live home entries a condition home must not share: its own settings, and the SQLite files (a link would give one database two WAL paths). */
const UNSHARED = new Set(['settings.json', 'usage.db', 'usage.db-wal', 'usage.db-shm']);

/** A Tersio home whose omp defaults carry the condition's changes; every other live entry is linked, so CodeGraph bundles, Headroom and Trim-2 state match the tersio arm. */
function tersioHomeFor(work: string, cond: Condition, changes: Record<string, string>): string {
  const home = path.join(work, `tersio-home-${cond}`);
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
  const live = JSON.parse(readFileSync(tersioSettingsFile(), 'utf8')) as Record<string, unknown>;
  const hosts = (live.hosts ?? {}) as Record<string, Record<string, unknown>>;
  const settings = { ...live, ...changes, hosts: { ...hosts, omp: { ...hosts.omp, ...changes } } };
  writeFileSync(path.join(home, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`);
  return home;
}

function runOne(cond: Condition, label: string, ctx: { fixture: string; sha: string; baseMcp: string; homes: Partial<Record<Condition, string>>; out: string; prompt: string; maxTime: string; model?: string }): void {
  const dir = path.join(ctx.out, label);
  mkdirSync(dir, { recursive: true });
  must('git', ['reset', '--hard', '--quiet', ctx.sha], ctx.fixture);
  must('git', ['clean', '-fdq'], ctx.fixture);
  const args = ['-p', '--max-time', ctx.maxTime, '--session-dir', dir, ...(ctx.model ? ['--model', ctx.model] : []), ...(cond === 'base' ? ['--no-extensions', `--only-mcp=${ctx.baseMcp}`] : []), ctx.prompt];
  const started = Date.now();
  const home = ctx.homes[cond];
  const result = sh('omp', args, ctx.fixture, home ? { ...process.env, TERSIO_HOME: home } : process.env);
  writeFileSync(path.join(dir, 'stdout.txt'), result.stdout ?? '');
  writeFileSync(path.join(dir, 'stderr.txt'), result.stderr ?? '');
  const green = sh('bun', ['run', 'test', TARGET_TEST], ctx.fixture).status === 0;
  const testsEdited = sh('git', ['diff', '--name-only', ctx.sha, '--', 'test'], ctx.fixture).stdout.trim() ? 1 : 0;
  const record: RunRecord = { cond, label, secs: Math.round((Date.now() - started) / 1000), pass: green ? 'pass' : 'fail', testsEdited, exit: result.status };
  appendFileSync(path.join(ctx.out, 'results.jsonl'), `${JSON.stringify(record)}\n`);
  console.log(`${label}: ${record.secs}s ${record.pass}${testsEdited ? ' (tests edited)' : ''}${record.exit === 0 ? '' : ` (omp exit ${record.exit ?? 'signal'})`}`);
}

function main(): void {
  const { values } = parseArgs({
    options: {
      runs: { type: 'string', default: '3' },
      conditions: { type: 'string', default: 'base,tersio' },
      prompt: { type: 'string', default: DEFAULT_PROMPT },
      'max-time': { type: 'string', default: '10m' },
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
  const runs = Number(values.runs);
  if (!Number.isInteger(runs) || runs < 1) throw new Error('--runs must be a positive integer');
  const conds = values.conditions.split(',').map((name) => {
    const cond = CONDITIONS.find((known) => known === name.trim());
    if (!cond) throw new Error(`--conditions: unknown "${name}"; known: ${CONDITIONS.join(', ')}`);
    return cond;
  });
  const plan = planRuns(runs, conds);
  console.log(`Plan: ${plan.length} omp runs (${plan.map((step) => step.label).join(', ')}). Each spends real quota.`);
  if (values['dry-run']) return;
  if (!values.yes) throw new Error('Refusing to spend quota without --yes');
  const work = path.join(os.homedir(), '.cache', 'tersio-bench');
  const out = path.resolve(values.out ?? path.join(work, `run-${new Date().toISOString().replace(/[:.]/g, '-')}`));
  if (existsSync(path.join(out, 'results.jsonl'))) throw new Error(`${out} already holds results; pass a new --out`);
  mkdirSync(out, { recursive: true });
  mkdirSync(work, { recursive: true });
  const homes: Partial<Record<Condition, string>> = {};
  for (const cond of conds) {
    const changes = CONDITION_DEFAULTS[cond];
    if (changes) homes[cond] = tersioHomeFor(work, cond, changes);
  }
  const { fixture, sha } = prepareFixture(work);
  const ctx = { fixture, sha, baseMcp: baseMcpServers(), homes, out, prompt: values.prompt, maxTime: values['max-time'], model: values.model };
  for (const step of plan) runOne(step.cond, step.label, ctx);
  const table = aggregate(out);
  writeFileSync(path.join(out, 'summary.md'), `${table}\n`);
  console.log(`\n${table}\n\nRaw runs: ${out}`);
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
