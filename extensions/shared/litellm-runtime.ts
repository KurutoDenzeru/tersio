// The optional managed LiteLLM Gateway: one proxy plus its own Tokenfold compressor, owned through a state file.
// Tersio never writes models.yml or the upstream keys; it validates the user's config and supervises what it started.
import {execFileSync, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {
    chmodSync,
    closeSync,
    existsSync,
    linkSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {readPluginSettings} from './plugin-settings.ts';
import {resolveTokenfoldBinary, tersioHome, withResolvers} from './utils.ts';

/** The pinned proxy release: the guardrail contract this integration is validated against. */
export const LITELLM_PROXY_PIN = 'litellm[proxy]==1.112.3';

const GATEWAY_PORT = 4000;
const COMPRESSOR_PORT = 8792;
const GATEWAY_READY_PATH = '/health/liveliness';
const COMPRESSOR_READY_PATH = '/readyz';

export interface LitellmGatewaySettings {
  enabled: boolean;
  port: number;
  compressorPort: number;
  configFile: string;
}

function portOf(value: unknown, fallback: number): number {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : fallback;
}

export function litellmDir(): string {
  return path.join(tersioHome(), 'litellm');
}

export function gatewayStateFile(): string {
  return path.join(litellmDir(), 'service.json');
}

export function litellmGatewaySettings(): LitellmGatewaySettings {
  const stored = readPluginSettings();
  const configured = typeof stored.litellmGatewayConfig === 'string' ? stored.litellmGatewayConfig.trim() : '';
  return {
    enabled: stored.litellmGatewayEnabled === true,
    port: portOf(stored.litellmGatewayPort, GATEWAY_PORT),
    compressorPort: portOf(stored.litellmCompressorPort, COMPRESSOR_PORT),
    configFile: configured || path.join(litellmDir(), 'config.yaml'),
  };
}

export interface OwnedProcess {
  pid: number;
  port: number;
}

export interface GatewayState {
  startedAt: string;
  config: string;
  gateway: OwnedProcess;
  compressor: OwnedProcess;
}

function ownedProcess(value: unknown): OwnedProcess | null {
  const record = value as Partial<OwnedProcess> | null;
  if (!record || !Number.isInteger(record.pid) || !Number.isInteger(record.port)) return null;
  return { pid: record.pid as number, port: record.port as number };
}

/** A missing or corrupt state file is `null`: nothing was started by this store. */
export function readGatewayState(): GatewayState | null {
  try {
    const parsed = JSON.parse(readFileSync(gatewayStateFile(), 'utf8')) as Partial<GatewayState>;
    const gateway = ownedProcess(parsed.gateway);
    const compressor = ownedProcess(parsed.compressor);
    if (!gateway || !compressor) return null;
    return {
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
      config: typeof parsed.config === 'string' ? parsed.config : '',
      gateway,
      compressor,
    };
  } catch {
    return null;
  }
}

/** The entry whose `guardrail:` is `tokenfold`, joined back into text for the key checks. */
function guardrailBlock(text: string): string | null {
  const lines = text.split(/\r?\n/).map((line) => line.replace(/\s+#.*$/, '').trimEnd());
  const hit = lines.findIndex((line) => /^\s*-?\s*guardrail:\s*["']?tokenfold["']?$/.test(line));
  if (hit === -1) return null;
  let start = hit;
  while (start > 0 && !/^\s*-\s/.test(lines[start]!)) start -= 1;
  const block: string[] = [];
  for (let i = start; i < lines.length; i += 1) {
    if (i !== start && (/^\s*-\s/.test(lines[i]!) || /^\S/.test(lines[i]!))) break;
    block.push(lines[i]!);
  }
  return block.join('\n');
}

function configValue(block: string, key: string): string | null {
  const raw = new RegExp(`^\\s*${key}:\\s*(.*?)\\s*$`, 'm').exec(block)?.[1] ?? null;
  return raw === null ? null : raw.replace(/^["']|["']$/g, '');
}

// YAML booleans the validator must read as false; `False` and `no` are valid in a hand-edited file.
const YAML_FALSE = new Set(['false', 'no', 'off']);
const YAML_TRUE = new Set(['true', 'yes', 'on']);

/**
 * The keys without which the guardrail is not the compressor this stack starts.
 * Problems name the offending key, so a refusal is actionable without reading the code.
 */
export function validateGatewayConfig(text: string, compressorPort: number): string[] {
  const block = guardrailBlock(text);
  if (block === null) {
    return ['guardrails: no entry with `guardrail: tokenfold`; the proxy would run without the compressor'];
  }
  const problems: string[] = [];
  const expectedBase = `http://127.0.0.1:${compressorPort}`;
  const apiBase = configValue(block, 'api_base');
  if (apiBase === null) problems.push(`api_base: missing — set ${expectedBase}`);
  else if (apiBase.replace(/\/$/, '') !== expectedBase) {
    problems.push(`api_base: ${apiBase} — expected ${expectedBase}, the compressor this stack starts`);
  }
  const ccr = configValue(block, 'ccr_retrieval');
  if (ccr === null || !YAML_FALSE.has(ccr.toLowerCase())) {
    problems.push(
      `ccr_retrieval: ${ccr ?? 'missing'} — set false; retrieval injects a tool and extra inference inside the proxy`,
    );
  }
  // A guardrail that is not pre_call never sees the request, and one that is not default_on is
  // never selected: both would leave the proxy running with no compressor.
  const mode = configValue(block, 'mode');
  if (mode !== 'pre_call') problems.push(`mode: ${mode ?? 'missing'} — set pre_call, the hook the compressor runs on`);
  const defaultOn = configValue(block, 'default_on');
  if (defaultOn === null || !YAML_TRUE.has(defaultOn.toLowerCase()))
    problems.push(`default_on: ${defaultOn ?? 'missing'} — set true, or the guardrail is never selected`);
  const fallback = configValue(block, 'unreachable_fallback');
  if (fallback !== null && fallback !== 'fail_closed') {
    problems.push(
      `unreachable_fallback: ${fallback} — set fail_closed so a dead compressor never forwards uncompressed`,
    );
  }
  return problems;
}

export function gatewayConfigTemplate(compressorPort: number): string {
  return `# Tersio validates this file and starts the processes; you own the upstream model and its key.
model_list:
  - model_name: coding-gw
    litellm_params:
      model: openai/gpt-5
      api_key: os.environ/OPENAI_API_KEY

guardrails:
  - guardrail_name: tokenfold-compression
    litellm_params:
      guardrail: tokenfold
      mode: pre_call
      api_base: http://127.0.0.1:${compressorPort}
      default_on: true
      ccr_retrieval: false
      unreachable_fallback: fail_closed
      timeout: 30

general_settings:
  master_key: os.environ/LITELLM_MASTER_KEY

litellm_settings:
  num_retries: 0
router_settings:
  num_retries: 0
  allowed_fails: 0
  fallbacks: []
`;
}

export async function probeUrl(url: string, budgetMs = 700): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(budgetMs) });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}

function portFree(port: number): Promise<boolean> {
  const { promise, resolve } = withResolvers<boolean>();
  const server = net.createServer();
  server.once('error', () => resolve(false));
  server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  return promise;
}

async function waitForHttp(url: string, childPid: number | undefined, budgetMs: number): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (!childPid || !alive(childPid)) return false;
    if (await probeUrl(url, 500)) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when a command line carries `--port <port>` and the tool it must be. A recycled pid whose
 * unrelated command happens to mention the port is not ours to signal.
 */
export function argvIs(argv: string | null, port: number, tool: string): boolean {
  if (!argv) return false;
  if (!new RegExp(`(^|\\s)--port[ =]${port}(\\s|$)`).test(argv)) return false;
  return argv.toLowerCase().includes(tool);
}

function processArgv(pid: number): string | null {
  // Windows has no `ps` executable (PowerShell aliases it), so the command line comes from the
  // process provider instead; the same argv test then decides ownership on every platform.
  const command = process.platform === 'win32' ? 'powershell' : 'ps';
  const args =
    process.platform === 'win32'
      ? [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
        ]
      : ['-o', 'command=', '-p', String(pid)];
  try {
    const out = execFileSync(command, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out === '' ? null : out;
  } catch {
    // A platform that cannot report a command line cannot prove ownership, so nothing is signalled.
    return null;
  }
}

/** The substring that identifies each managed child's command line. */
const TOOL_OF = { gateway: 'litellm', compressor: 'tokenfold' } as const;

function ownedNow(kind: keyof typeof TOOL_OF, process: OwnedProcess): boolean {
  return alive(process.pid) && argvIs(processArgv(process.pid), process.port, TOOL_OF[kind]);
}

function compressorEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('TOKENFOLD_') || key.includes('_TARGET_')) continue;
    env[key] = value;
  }
  return {
    ...env,
    TOKENFOLD_SKIP_UPSTREAM_CHECK: '1',
    TOKENFOLD_TELEMETRY: 'off',
    TOKENFOLD_BEACON: 'off',
    DO_NOT_TRACK: '1',
    TOKENFOLD_COMPRESSION_CACHE_MB: '16',
  };
}

export interface StackResult {
  ok: boolean;
  detail: string;
}

/**
 * A managed child's own words are the only diagnosis when it exits before answering: a missing
 * master key and a bad model list both look like "did not answer" without them.
 */
function detach(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  logName: string,
): { pid?: number; log: string; error: string | null } {
  const log = path.join(litellmDir(), `${logName}.log`);
  mkdirSync(litellmDir(), { recursive: true });
  const fd = openSync(log, 'w');
  const child = spawn(command, args, { detached: true, stdio: ['ignore', fd, fd], env });
  closeSync(fd);
  child.unref();
  // A missing binary is not a slow start: the reason must reach the readiness wait, so the listener
  // updates this same object rather than a local copy taken before the event fires.
  const result: { pid?: number; log: string; error: string | null } = { pid: child.pid, log, error: null };
  child.on('error', (cause: Error) => {
    result.error = cause.message;
  });
  return result;
}

/** The last lines a child wrote, for a failure that would otherwise be silent. */
function logTail(file: string): string {
  try {
    const text = readFileSync(file, 'utf8').trim();
    return text === '' ? '' : `; it said: ${text.split(/\r?\n/).slice(-3).join(' | ').slice(-400)}`;
  } catch {
    return '';
  }
}

function writeState(state: GatewayState): void {
  mkdirSync(litellmDir(), { recursive: true });
  const file = gatewayStateFile();
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  // An existing file keeps its mode, so apply it explicitly.
  try {
    chmodSync(file, 0o600);
  } catch {
    /* a filesystem without modes is not a reason to fail the start */
  }
}

async function terminate(pid: number): Promise<void> {
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (!alive(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
}

/**
 * One start or stop at a time, across processes: two overlapping starts both pass the port checks,
 * and the loser's children then hold the ports with no state file that could ever stop them.
 */
function acquireStackLock(): (() => void) | string | null {
  const file = path.join(litellmDir(), 'stack.lock');
  // null is "a live owner has it"; a string is a refusal, because an exclusive lock cannot be
  // published here and starting without one would let two runs overlap.
  const take = (): (() => void) | string | null => {
    // The lock must never be visible without its owner: `wx` creates the file before the pid is
    // written, and a contender reading that empty file would reclaim a live lock. Write beside it
    // and link, which publishes the complete file in one atomic step and fails when one exists.
    // A unique name per attempt: a SIGKILL between the write and the unlink can leave the staged
    // file behind, and with a fixed name a later pid reuse would wedge every start on EEXIST.
    const staged = `${file}.${process.pid}.${randomUUID()}.staged`;
    try {
      writeFileSync(staged, String(process.pid), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    } catch (error) {
      return `cannot stage the stack lock in ${litellmDir()} (${(error as Error).message})`;
    }
    try {
      linkSync(staged, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null;
      // No atomic publish means no exclusive lock: fail closed instead of creating it ownerless.
      return `this filesystem cannot publish the stack lock atomically (${(error as Error).message})`;
    } finally {
      rmSync(staged, { force: true });
    }
    return () => rmSync(file, { force: true });
  };
  try {
    mkdirSync(litellmDir(), { recursive: true });
  } catch (error) {
    return `cannot create the LiteLLM state directory ${litellmDir()} (${(error as Error).message})`;
  }
  const took = take();
  if (typeof took === 'string') return took;
  if (took) return took;
  // A crashed start leaves the file behind, so only a live holder keeps the lock.
  let raw = '';
  try {
    raw = readFileSync(file, 'utf8').trim();
  } catch {
    return null;
  }
  const holder = Number(raw);
  if (Number.isInteger(holder) && holder > 0 && stillHolding(holder)) return null;
  // Reclaim without unlinking a lock a new owner just wrote: move whatever is there aside, prove
  // it is still the dead owner's file, and only then drop it. A rename is atomic, so no other
  // contender can slip its own lock in between the check and the removal.
  const aside = `${file}.${process.pid}.stale`;
  try {
    renameSync(file, aside);
  } catch {
    // Gone already: the next attempt takes the slot.
    return take();
  }
  let captured = '';
  try {
    captured = readFileSync(aside, 'utf8').trim();
  } catch {
    /* deleted under us */
  }
  rmSync(aside, { force: true });
  // Compare against what was read, not the parsed number: an empty or non-numeric file has no
  // owner to keep busy, and comparing with '0' would restore it and block every later run.
  if (captured !== raw) {
    // A new owner wrote between the read and the rename: give the lock back if the slot is free.
    try {
      writeFileSync(file, captured, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    } catch {
      /* a newer owner already holds it */
    }
    return null;
  }
  return take();
}

/**
 * A pid alone cannot prove the lock is live: a crashed CLI's pid gets reused, and then every
 * start and stop would refuse for the life of that unrelated process.
 */
function stillHolding(pid: number): boolean {
  if (!alive(pid)) return false;
  const argv = processArgv(pid);
  // A platform that cannot report a command line cannot prove the holder is gone; refuse instead
  // of risking two starts at once.
  if (argv === null) return true;
  // Only the verb: `enable` and `disable` take the same lock through startStack/stopStack, so
  // requiring `start|stop` here would read their live lock as stale and let two runs proceed.
  return /(^|\s)litellm(\s|$)/.test(argv);
}

async function withStackLock<T>(work: () => Promise<T>): Promise<T | { locked: true } | { failed: string }> {
  const lock = acquireStackLock();
  if (lock === null) return { locked: true };
  if (typeof lock === 'string') return { failed: lock };
  try {
    return await work();
  } finally {
    lock();
  }
}

export async function startStack(): Promise<StackResult> {
  return withStackLock(startStackLocked).then((result) => lockOutcome(result));
}

function lockOutcome(result: unknown): StackResult {
  if (typeof result === 'object' && result !== null && 'locked' in result)
    return { ok: false, detail: 'another tersio litellm start or stop is running' };
  if (typeof result === 'object' && result !== null && 'failed' in result)
    return { ok: false, detail: String((result as { failed: string }).failed) };
  return result as StackResult;
}

async function startStackLocked(): Promise<StackResult> {
  const settings = litellmGatewaySettings();
  if (!existsSync(settings.configFile)) {
    return { ok: false, detail: `no LiteLLM config at ${settings.configFile}; write one with: tersio litellm init` };
  }
  const problems = validateGatewayConfig(readFileSync(settings.configFile, 'utf8'), settings.compressorPort);
  if (problems.length > 0) return { ok: false, detail: problems.join('; ') };

  const existing = readGatewayState();
  if (existing && ownedNow('gateway', existing.gateway) && ownedNow('compressor', existing.compressor)) {
    return {
      ok: true,
      detail: `already running (gateway pid ${existing.gateway.pid}, compressor pid ${existing.compressor.pid})`,
    };
  }
  if (!(await portFree(settings.port))) {
    return {
      ok: false,
      detail: `port ${settings.port} is already in use; stop the process that holds it, or move the gateway: tersio litellm set litellmGatewayPort <port>`,
    };
  }
  if (!(await portFree(settings.compressorPort))) {
    return {
      ok: false,
      detail: `port ${settings.compressorPort} is already in use; stop the process that holds it, or move the compressor: tersio litellm set litellmCompressorPort <port>`,
    };
  }
  const tokenfold = resolveTokenfoldBinary();
  if (!tokenfold)
    return { ok: false, detail: 'Tokenfold binary not found on PATH; the guardrail would have no compressor' };

  const compressor = detach(
    tokenfold,
    ['proxy', '--no-telemetry', '--host', '127.0.0.1', '--port', String(settings.compressorPort), '--mode', 'cache'],
    compressorEnv(),
    'compressor',
  );
  if (
    !(await waitForHttp(`http://127.0.0.1:${settings.compressorPort}${COMPRESSOR_READY_PATH}`, compressor.pid, 15_000))
  ) {
    if (compressor.pid) await terminate(compressor.pid);
    return {
      ok: false,
      detail: `the compressor did not answer on 127.0.0.1:${settings.compressorPort}${compressor.error ? ` (${compressor.error})` : ''}${logTail(compressor.log)}`,
    };
  }

  // `uv tool run` keeps the proxy out of the Tokenfold env, whose LiteLLM is the SDK and cannot boot a proxy.
  const gateway = detach(
    'uv',
    [
      'tool',
      'run',
      '--from',
      LITELLM_PROXY_PIN,
      'litellm',
      '--config',
      settings.configFile,
      '--host',
      '127.0.0.1',
      '--port',
      String(settings.port),
    ],
    process.env,
    'proxy',
  );
  if (!(await waitForHttp(`http://127.0.0.1:${settings.port}${GATEWAY_READY_PATH}`, gateway.pid, 60_000))) {
    if (gateway.pid) await terminate(gateway.pid);
    if (compressor.pid) await terminate(compressor.pid);
    return {
      ok: false,
      detail: `the LiteLLM proxy did not answer on 127.0.0.1:${settings.port}${gateway.error ? ` (${gateway.error})` : ' (first run installs it; try again)'}${logTail(gateway.log)}`,
    };
  }

  // Without the state file nothing can ever stop these two, so a failed write rolls them back.
  try {
    writeState({
      startedAt: new Date().toISOString(),
      config: settings.configFile,
      gateway: { pid: gateway.pid!, port: settings.port },
      compressor: { pid: compressor.pid!, port: settings.compressorPort },
    });
  } catch (error) {
    if (gateway.pid) await terminate(gateway.pid);
    if (compressor.pid) await terminate(compressor.pid);
    return { ok: false, detail: `both services stopped: the state file was not written (${(error as Error).message})` };
  }
  return {
    ok: true,
    detail: `gateway on 127.0.0.1:${settings.port}, compressor on 127.0.0.1:${settings.compressorPort}`,
  };
}

export async function stopStack(): Promise<StackResult> {
  return withStackLock(stopStackLocked).then((result) => lockOutcome(result));
}

async function stopStackLocked(): Promise<StackResult> {
  const state = readGatewayState();
  if (!state) return { ok: true, detail: 'no managed gateway is recorded; nothing to stop' };
  const refused: string[] = [];
  const handled: string[] = [];
  // The gateway goes first: it is the one holding the guardrail connection open.
  for (const [name, owned] of [
    ['gateway', state.gateway],
    ['compressor', state.compressor],
  ] as const) {
    // A pid that is gone has no ownership left to prove: a crashed or SIGKILLed process is already stopped.
    if (!alive(owned.pid)) {
      handled.push(`${name} pid ${owned.pid} already gone`);
      continue;
    }
    if (!argvIs(processArgv(owned.pid), owned.port, TOOL_OF[name])) {
      refused.push(`${name} pid ${owned.pid} is not the process recorded on port ${owned.port}`);
      continue;
    }
    await terminate(owned.pid);
    handled.push(`${name} pid ${owned.pid} stopped`);
  }
  if (refused.length > 0) {
    return { ok: false, detail: `${refused.join('; ')}; state kept in ${gatewayStateFile()}` };
  }
  rmSync(gatewayStateFile(), { force: true });
  return { ok: true, detail: handled.join(', ') };
}

export interface GatewayStatus {
  state: GatewayState | null;
  gatewayUp: boolean;
  compressorUp: boolean;
}

export async function gatewayStatus(): Promise<GatewayStatus> {
  const settings = litellmGatewaySettings();
  const state = readGatewayState();
  const [gatewayUp, compressorUp] = await Promise.all([
    probeUrl(`http://127.0.0.1:${state?.gateway.port ?? settings.port}${GATEWAY_READY_PATH}`),
    probeUrl(`http://127.0.0.1:${state?.compressor.port ?? settings.compressorPort}${COMPRESSOR_READY_PATH}`),
  ]);
  return { state, gatewayUp, compressorUp };
}
