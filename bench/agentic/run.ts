// Agentic A/B for omp: the same task with Tersio on and off, on a throwaway clone of this repo with one injected bug.
// Spends real model quota, so a run needs --yes. `--aggregate <dir>` re-reads a finished run and spends nothing.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, appendFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { getCodeGraph } from '../../extensions/codegraph/shared.ts';
import { readCodegraphDefault } from '../../extensions/shared/plugin-settings.ts';
import { ompAgentDir, shimCommand } from '../../extensions/shared/utils.ts';
import { ALL_OFF, presetChanges, tersioHomeFor, type HomeChanges } from '../homes.ts';
import { CONDITIONS, openedFiles, parseRecords, parseSession, planRuns, renderMarkdown, summarize } from './metrics.ts';
import type { Condition, RunRecord, RunResult } from './metrics.ts';

const HELP = `bun bench/agentic/run.ts [--runs N] [--conditions base,tersio] [--prompt TEXT] [--max-time 10m] [--out DIR] --yes
bun bench/agentic/run.ts --dry-run          print the plan, start nothing
bun bench/agentic/run.ts --aggregate DIR    re-aggregate a finished run, no omp

Host: omp only. base = omp --no-extensions with every MCP server except tersio; tersio = omp as installed.
tersio-nocg = tersio with CodeGraph off; codegraph = Tersio with CodeGraph on and every other mode off.
tersio-ultra / tersio-full / tersio-lite / tersio-off = tersio with Caveman and Ponytail at ultra / full / lite / off; tersio-nohr = tersio with Headroom off.
rtk / pstack = every mode off except RTK / pstack. combo-<preset>[-hr][-ps][-cg] = a Combo preset with Headroom, pstack and CodeGraph added; -all is all three.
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

/** Stdout of a git command that must succeed: a run is not scored on a tree git could not inspect. */
function gitOut(args: string[], cwd: string): string {
  const r = sh('git', args, cwd);
  if (r.error || r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.error?.message ?? (r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
}

/** Whether a run touched test/: edits to tracked files, committed or not (diff against the bug commit), and new untracked files. */
function testsTouched(cwd: string, sha: string): boolean {
  return gitOut(['diff', '--name-only', sha, '--', 'test'], cwd) !== '' || gitOut(['ls-files', '--others', '--exclude-standard', '--', 'test'], cwd) !== '';
}

/**
 * omp.cmd runs through `cmd.exe /d /s /c` and shimCommand adds no quoting. Node quotes an argument only when it holds whitespace or a quote,
 * and cmd.exe neither understands Node's `\"` escape nor skips `%VAR%` expansion or line breaks inside quotes; unquoted, it also acts on `& | < > ^ ( ) !`.
 * No portable escaping covers those, so a run that would hit one stops before it spends quota.
 */
function cmdUnsafeArg(arg: string): boolean {
  return /["%\r\n]/.test(arg) || (!/\s/.test(arg) && /[&|<>^()!]/.test(arg));
}

/** The target test, run in `cwd`. Output has no colour codes: a launch error has `error` set, a test failure only a non-zero status. */
function runTargetTest(cwd: string) {
  return sh('bun', ['run', 'test', TARGET_TEST], cwd, { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' });
}

/** A clone of this repo with `case 3:` removed from rtk-rewrite.ts: the rtk tests then report exactly one failure. Returns the bug commit, which every run resets to. */
function prepareFixture(work: string): { fixture: string; sha: string } {
  const fixture = path.join(work, 'fixture');
  rmSync(fixture, { recursive: true, force: true });
  must('git', ['clone', '--quiet', '--no-hardlinks', repoRoot, fixture], work);
  // A junction needs no privilege on Windows; on POSIX the type is ignored.
  symlinkSync(path.join(repoRoot, 'node_modules'), path.join(fixture, 'node_modules'), 'junction');
  // The unmodified clone must pass first, or a broken checkout or launch would pass for a caught bug below.
  const clean = runTargetTest(fixture);
  if (clean.error || clean.status !== 0) {
    throw new Error(`the unmodified fixture does not pass ${TARGET_TEST}: ${clean.error?.message ?? `${clean.stdout}${clean.stderr}`.trim().slice(-800)}`);
  }
  const file = path.join(fixture, 'extensions/shared/rtk-rewrite.ts');
  const source = readFileSync(file, 'utf8');
  const bugged = source.replace('    case 0:\n    case 3:\n', '    case 0:\n');
  if (bugged === source) throw new Error('bug injection found no `case 3:` in rtk-rewrite.ts; update bench/agentic/run.ts');
  writeFileSync(file, bugged);
  must('git', ['-c', 'user.email=bench@local', '-c', 'user.name=bench', 'commit', '-qam', 'bench: inject bug'], fixture);
  const sha = sh('git', ['rev-parse', 'HEAD'], fixture).stdout.trim();
  const failing = runTargetTest(fixture);
  if (failing.error) throw new Error(`could not run the target test on the bugged fixture: ${failing.error.message}`);
  if (failing.status === 0) throw new Error('fixture is green: the injected bug is not caught by the target test');
  // Exactly one failing test: a crash, a missing module or a different failure is a broken setup, not the bug.
  if (!/Tests\s+1 failed\b/.test(`${failing.stdout}${failing.stderr}`)) {
    throw new Error(`the bugged fixture did not fail with exactly one test failure:\n${`${failing.stdout}${failing.stderr}`.trim().slice(-800)}`);
  }
  sh('bun', [path.join(repoRoot, 'tersio.ts'), 'codegraph', 'init'], fixture);
  return { fixture, sha };
}

/** Every MCP server in the agent dir omp resolves (profile and env overrides included) except Tersio's, for `--only-mcp`. A copied agent.db was signed out in testing, so no login is copied. */
function baseMcpServers(): string {
  const agentDir = ompAgentDir();
  if (!agentDir) throw new Error('the omp profile in OMP_PROFILE / PI_PROFILE is invalid; fix it before a benchmark');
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
// rtkDefault is a boolean, so 'off' would be ignored and the live true would hold.
const CONDITION_DEFAULTS: Partial<Record<Condition, HomeChanges>> = {
  codegraph: { ...ALL_OFF, codegraphDefault: 'on', codegraphSync: 'manual' },
  'tersio-nocg': { codegraphDefault: 'off' },
  rtk: { ...ALL_OFF, rtkDefault: true },
  tokenfold: { ...ALL_OFF, tokenfoldDefault: 'on' },
  'combo-lite': presetChanges('lite', []),
  'combo-lite-hr': presetChanges('lite', ['hr']),
  'combo-lite-ps': presetChanges('lite', ['ps']),
  'combo-lite-cg': presetChanges('lite', ['cg']),
  'combo-lite-hr-ps': presetChanges('lite', ['hr', 'ps']),
  'combo-lite-hr-cg': presetChanges('lite', ['hr', 'cg']),
  'combo-lite-ps-cg': presetChanges('lite', ['ps', 'cg']),
  'combo-lite-all': presetChanges('lite', ['hr', 'ps', 'cg']),
  'combo-balanced': presetChanges('balanced', []),
  'combo-balanced-hr': presetChanges('balanced', ['hr']),
  'combo-balanced-ps': presetChanges('balanced', ['ps']),
  'combo-balanced-cg': presetChanges('balanced', ['cg']),
  'combo-balanced-hr-ps': presetChanges('balanced', ['hr', 'ps']),
  'combo-balanced-hr-cg': presetChanges('balanced', ['hr', 'cg']),
  'combo-balanced-ps-cg': presetChanges('balanced', ['ps', 'cg']),
  'combo-balanced-all': presetChanges('balanced', ['hr', 'ps', 'cg']),
  'combo-max': presetChanges('max', []),
  'combo-max-hr': presetChanges('max', ['hr']),
  'combo-max-ps': presetChanges('max', ['ps']),
  'combo-max-cg': presetChanges('max', ['cg']),
  'combo-max-hr-ps': presetChanges('max', ['hr', 'ps']),
  'combo-max-hr-cg': presetChanges('max', ['hr', 'cg']),
  'combo-max-ps-cg': presetChanges('max', ['ps', 'cg']),
  'combo-max-all': presetChanges('max', ['hr', 'ps', 'cg']),
  'tersio-ultra': { cavemanDefault: 'ultra', ponytailDefault: 'ultra', comboDefault: 'off' },
  'tersio-full': { cavemanDefault: 'full', ponytailDefault: 'full', comboDefault: 'off' },
  'tersio-lite': { cavemanDefault: 'lite', ponytailDefault: 'lite', comboDefault: 'off' },
  'tersio-off': { cavemanDefault: 'off', ponytailDefault: 'off', comboDefault: 'off' },
  'tersio-nohr': { headroomDefault: 'off' },
};

/** The main session file of a run folder, or null when omp wrote none. */
function primarySession(dir: string): string | null {
  const file = sessionFiles(dir).find((name) => path.dirname(name) === dir);
  return file ? readFileSync(file, 'utf8') : null;
}

/** Opened files inside the fixture that the fixture's CodeGraph index does not hold. A read of a path the fixture does not hold is a miss, not a touched file. */
async function uncoveredFiles(fixture: string, jsonl: string): Promise<number> {
  const paths = openedFiles(jsonl)
    .filter((file) => !file.includes('://'))
    .map((file) => path.relative(fixture, path.resolve(fixture, file)).split(path.sep).join('/'))
    .filter((file) => !file.startsWith('..') && !path.isAbsolute(file) && existsSync(path.join(fixture, file)));
  const cg = await getCodeGraph(fixture, false);
  try {
    if (typeof cg.getFile !== 'function') throw new Error('this CodeGraph bundle cannot list its indexed files');
    return paths.filter((file) => cg.getFile?.(file) == null).length;
  } finally {
    cg.close();
  }
}

/** The CodeGraph mode a scratch home resolves to, through the same resolver the extension calls. */
function homeCodegraphMode(home: string): 'on' | 'off' {
  const before = process.env.TERSIO_HOME;
  process.env.TERSIO_HOME = home;
  try {
    return readCodegraphDefault('omp');
  } finally {
    if (before === undefined) delete process.env.TERSIO_HOME;
    else process.env.TERSIO_HOME = before;
  }
}

async function runOne(cond: Condition, label: string, ctx: { fixture: string; sha: string; baseMcp: string; homes: Partial<Record<Condition, string>>; codegraph: Partial<Record<Condition, 'on' | 'off'>>; out: string; prompt: string; maxTime: string; model?: string }): Promise<void> {
  const dir = path.join(ctx.out, label);
  mkdirSync(dir, { recursive: true });
  must('git', ['reset', '--hard', '--quiet', ctx.sha], ctx.fixture);
  must('git', ['clean', '-fdq'], ctx.fixture);
  const args = ['-p', '--max-time', ctx.maxTime, '--session-dir', dir, ...(ctx.model ? ['--model', ctx.model] : []), ...(cond === 'base' ? ['--no-extensions', `--only-mcp=${ctx.baseMcp}`] : []), ctx.prompt];
  const started = Date.now();
  const home = ctx.homes[cond];
  // omp is an `omp.cmd` shim on Windows, which cannot be spawned directly.
  const shim = shimCommand('omp', args);
  if (shim.cmd !== 'omp') {
    const unsafe = args.find(cmdUnsafeArg);
    if (unsafe !== undefined) throw new Error(`Windows runs omp through cmd.exe, which cannot take this argument safely: ${JSON.stringify(unsafe)}. Drop the quote, %, line break or shell character from --prompt or --out.`);
  }
  const result = sh(shim.cmd, shim.args, ctx.fixture, home ? { ...process.env, TERSIO_HOME: home } : process.env);
  writeFileSync(path.join(dir, 'stdout.txt'), result.stdout ?? '');
  writeFileSync(path.join(dir, 'stderr.txt'), result.stderr ?? '');
  // Diff against the bug commit catches edits omp committed; the untracked list catches new test files. It runs before the verify run, which may write files.
  const testsEdited = testsTouched(ctx.fixture, ctx.sha) ? 1 : 0;
  const green = runTargetTest(ctx.fixture).status === 0;
  const session = primarySession(dir);
  const uncovered = ctx.codegraph[cond] === 'on' && session !== null ? await uncoveredFiles(ctx.fixture, session) : null;
  const record: RunRecord = { cond, label, secs: Math.round((Date.now() - started) / 1000), pass: green ? 'pass' : 'fail', testsEdited, uncovered, exit: result.status };
  appendFileSync(path.join(ctx.out, 'results.jsonl'), `${JSON.stringify(record)}\n`);
  console.log(`${label}: ${record.secs}s ${record.pass}${testsEdited ? ' (tests edited)' : ''}${uncovered ? ` (${uncovered} uncovered files)` : ''}${record.exit === 0 ? '' : ` (omp exit ${record.exit ?? 'signal'})`}`);
}

async function main(): Promise<void> {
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
  const cache = path.join(os.homedir(), '.cache', 'tersio-bench');
  const out = path.resolve(values.out ?? path.join(cache, `run-${new Date().toISOString().replace(/[:.]/g, '-')}`));
  // The clone and the condition homes are per output folder, so two benchmarks never reset each other's fixture.
  const work = path.join(cache, `work-${createHash('sha1').update(out).digest('hex').slice(0, 10)}`);
  mkdirSync(out, { recursive: true });
  // The lock file is created exclusively, so two invocations on one --out cannot both pass; it goes when the run ends.
  const lock = path.join(out, '.lock');
  try {
    writeFileSync(lock, String(process.pid), { flag: 'wx' });
  } catch {
    throw new Error(`${out} is in use by another run; pass a new --out`);
  }
  const earlier = readdirSync(out).filter((name) => name !== '.lock');
  if (earlier.length > 0) {
    rmSync(lock, { force: true });
    throw new Error(`${out} is not empty (${earlier.slice(0, 3).join(', ')}${earlier.length > 3 ? ', ...' : ''}); pass a new --out`);
  }
  try {
    mkdirSync(work, { recursive: true });
    const homes: Partial<Record<Condition, string>> = {};
    const codegraph: Partial<Record<Condition, 'on' | 'off'>> = {};
    for (const cond of conds) {
      const changes = CONDITION_DEFAULTS[cond];
      if (!changes) continue;
      homes[cond] = tersioHomeFor(work, cond, changes);
      codegraph[cond] = homeCodegraphMode(homes[cond]);
      // The home is the only input the extension reads, so a wrong value means the arm measures nothing.
      const expected = changes.codegraphDefault;
      if (expected !== undefined && codegraph[cond] !== expected) {
        throw new Error(`${cond}: the scratch home resolves CodeGraph to "${codegraph[cond]}" but the arm sets it "${expected}"; the condition did not apply`);
      }
    }
    const { fixture, sha } = prepareFixture(work);
    const ctx = { fixture, sha, baseMcp: baseMcpServers(), homes, codegraph, out, prompt: values.prompt, maxTime: values['max-time'], model: values.model };
    for (const step of plan) await runOne(step.cond, step.label, ctx);
    const table = aggregate(out);
    writeFileSync(path.join(out, 'summary.md'), `${table}\n`);
    console.log(`\n${table}\n\nRaw runs: ${out}`);
  } finally {
    // The folder keeps whatever was written; a later run needs a new --out either way.
    rmSync(lock, { force: true });
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
