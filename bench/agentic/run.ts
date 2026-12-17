// Agentic A/B for omp: the same task with Tersio on and off, on a throwaway clone of this repo with one injected bug.
// Spends real model quota, so a run needs --yes. `--aggregate <dir>` re-reads a finished run and spends nothing.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, appendFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseRecords, parseSession, planRuns, renderMarkdown, summarize } from './metrics.ts';
import type { RunRecord, RunResult } from './metrics.ts';

const HELP = `bun bench/agentic/run.ts [--runs N] [--prompt TEXT] [--max-time 10m] [--out DIR] --yes
bun bench/agentic/run.ts --dry-run          print the plan, start nothing
bun bench/agentic/run.ts --aggregate DIR    re-aggregate a finished run, no omp

Host: omp only. base = omp --no-extensions with a copy of the agent dir minus the tersio MCP entry; tersio = omp as installed.
Each condition gets one discarded warm-up, then N measured runs, alternating order. Default task: fix the injected rtk-rewrite bug.`;

const DEFAULT_PROMPT =
  'Run `bun run test test/extensions/rtk`. One test fails. Fix the bug in the source file; do not edit any test. Stop when the run is green.';
const TARGET_TEST = 'test/extensions/rtk';
// Files copied into the base agent dir: credentials, models and settings omp needs, never sessions or caches.
const AGENT_FILES = ['.omniroute-key', 'AGENTS.md', 'agent.db', 'config.yml', 'mcp.json', 'models.db', 'skill-descriptions.db', 'keybindings.yml'];

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function sh(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env, timeoutMs = 0) {
  return spawnSync(cmd, args, { cwd, env, encoding: 'utf8', timeout: timeoutMs || undefined });
}

function must(cmd: string, args: string[], cwd: string): void {
  const r = sh(cmd, args, cwd);
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${(r.stderr || r.stdout).trim()}`);
}

/** A clone of this repo with `case 3:` removed from rtk-rewrite.ts: the rtk tests then report exactly one failure. */
function prepareFixture(work: string): string {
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
  const failing = sh('bun', ['run', 'test', TARGET_TEST], fixture);
  if (failing.status === 0) throw new Error('fixture is green: the injected bug is not caught by the target test');
  sh('bun', [path.join(repoRoot, 'tersio.ts'), 'codegraph', 'init'], fixture);
  return fixture;
}

/** The omp agent dir minus every sign of Tersio's MCP server, so the base run pays nothing for it. */
function prepareBaseAgent(work: string): string {
  const source = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), '.omp', 'agent');
  const target = path.join(work, 'base-agent');
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  for (const name of [...AGENT_FILES, 'managed-skills', 'agents']) {
    if (existsSync(path.join(source, name))) cpSync(path.join(source, name), path.join(target, name), { recursive: true });
  }
  writeFileSync(path.join(target, 'settings.json'), '{}\n');
  const mcp = path.join(target, 'mcp.json');
  if (existsSync(mcp)) {
    const config = JSON.parse(readFileSync(mcp, 'utf8')) as { mcpServers?: Record<string, unknown> };
    delete config.mcpServers?.tersio;
    writeFileSync(mcp, JSON.stringify(config, null, 2));
  }
  return target;
}

function sessionFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => path.join(dir, name));
}

/** One run directory: the top-level jsonl is the main session, every deeper one an advisor or sub-session. */
function readRun(record: RunRecord, dir: string): RunResult {
  const files = sessionFiles(dir);
  const primary = files.find((file) => path.dirname(file) === dir);
  if (!primary) throw new Error(`no session file in ${dir}`);
  const advisorCost = files
    .filter((file) => file !== primary)
    .reduce((total, file) => total + parseSession(readFileSync(file, 'utf8')).cost, 0);
  return { ...record, ...parseSession(readFileSync(primary, 'utf8')), advisorCost };
}

function aggregate(out: string): string {
  const records = parseRecords(readFileSync(path.join(out, 'results.jsonl'), 'utf8'));
  return renderMarkdown(summarize(records.map((record) => readRun(record, path.join(out, record.label)))));
}

function runOne(cond: 'base' | 'tersio', label: string, ctx: { fixture: string; baseAgent: string; out: string; prompt: string; maxTime: string }): void {
  const dir = path.join(ctx.out, label);
  mkdirSync(dir, { recursive: true });
  must('git', ['restore', '--source=HEAD', '--worktree', '--', 'extensions', 'test'], ctx.fixture);
  must('git', ['clean', '-fdq', '--', 'extensions', 'test'], ctx.fixture);
  const args = ['-p', '--max-time', ctx.maxTime, '--session-dir', dir, ...(cond === 'base' ? ['--no-extensions'] : []), ctx.prompt];
  const env = cond === 'base' ? { ...process.env, PI_CODING_AGENT_DIR: ctx.baseAgent } : process.env;
  const started = Date.now();
  const result = sh('omp', args, ctx.fixture, env);
  writeFileSync(path.join(dir, 'stdout.txt'), result.stdout ?? '');
  writeFileSync(path.join(dir, 'stderr.txt'), result.stderr ?? '');
  const green = sh('bun', ['run', 'test', TARGET_TEST], ctx.fixture).status === 0;
  const testsEdited = sh('git', ['diff', '--name-only', '--', 'test'], ctx.fixture).stdout.trim() ? 1 : 0;
  const record: RunRecord = { cond, label, secs: Math.round((Date.now() - started) / 1000), pass: green ? 'pass' : 'fail', testsEdited };
  appendFileSync(path.join(ctx.out, 'results.jsonl'), `${JSON.stringify(record)}\n`);
  console.log(`${label}: ${record.secs}s ${record.pass}${testsEdited ? ' (tests edited)' : ''}`);
}

function main(): void {
  const { values } = parseArgs({
    options: {
      runs: { type: 'string', default: '3' },
      prompt: { type: 'string', default: DEFAULT_PROMPT },
      'max-time': { type: 'string', default: '10m' },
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
  const plan = planRuns(runs);
  console.log(`Plan: ${plan.length} omp runs (${plan.map((step) => step.label).join(', ')}). Each spends real quota.`);
  if (values['dry-run']) return;
  if (!values.yes) throw new Error('Refusing to spend quota without --yes');
  const work = path.join(os.homedir(), '.cache', 'tersio-bench');
  const out = path.resolve(values.out ?? path.join(work, `run-${new Date().toISOString().replace(/[:.]/g, '-')}`));
  mkdirSync(out, { recursive: true });
  const ctx = { fixture: prepareFixture(work), baseAgent: prepareBaseAgent(work), out, prompt: values.prompt, maxTime: values['max-time'] };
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
