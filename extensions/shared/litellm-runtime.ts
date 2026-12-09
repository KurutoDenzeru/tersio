// The optional managed LiteLLM Gateway: one proxy plus its own Headroom compressor, owned through a state file.
// Tersio never writes models.yml or the upstream keys; it validates the user's config and supervises what it started.
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { readPluginSettings } from './plugin-settings.ts';
import { resolveHeadroomBinary, tersioHome } from './utils.ts';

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

/** The entry whose `guardrail:` is `headroom`, joined back into text for the key checks. */
function guardrailBlock(text: string): string | null {
  const lines = text.split(/\r?\n/).map((line) => line.replace(/\s+#.*$/, '').trimEnd());
  const hit = lines.findIndex((line) => /^\s*-?\s*guardrail:\s*headroom$/.test(line));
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

/**
 * The keys without which the guardrail is not the compressor this stack starts.
 * Problems name the offending key, so a refusal is actionable without reading the code.
 */
export function validateGatewayConfig(text: string, compressorPort: number): string[] {
  const block = guardrailBlock(text);
  if (block === null) {
    return ['guardrails: no entry with `guardrail: headroom`; the proxy would run without the compressor'];
  }
  const problems: string[] = [];
  const expectedBase = `http://127.0.0.1:${compressorPort}`;
  const apiBase = configValue(block, 'api_base');
  if (apiBase === null) problems.push(`api_base: missing — set ${expectedBase}`);
  else if (apiBase.replace(/\/$/, '') !== expectedBase) {
    problems.push(`api_base: ${apiBase} — expected ${expectedBase}, the compressor this stack starts`);
  }
  const ccr = configValue(block, 'ccr_retrieval');
  if (ccr !== 'false') {
    problems.push(
      `ccr_retrieval: ${ccr ?? 'missing'} — set false; retrieval injects a tool and extra inference inside the proxy`,
    );
  }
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
  - guardrail_name: headroom-compression
    litellm_params:
      guardrail: headroom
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
  const { promise, resolve } = Promise.withResolvers<boolean>();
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

/** True when a command line carries `--port <port>`; the recorded pid is only trusted when it does. */
export function argvHasPort(argv: string | null, port: number): boolean {
  if (!argv) return false;
  return new RegExp(`(^|\\s)--port[ =]${port}(\\s|$)`).test(argv);
}

function processArgv(pid: number): string | null {
  try {
    const out = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out === '' ? null : out;
  } catch {
    // A platform without `ps` cannot prove ownership, so nothing is signalled there.
    return null;
  }
}

function ownedNow(process: OwnedProcess): boolean {
  return alive(process.pid) && argvHasPort(processArgv(process.pid), process.port);
}

function compressorEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('HEADROOM_') || key.includes('_TARGET_')) continue;
    env[key] = value;
  }
  return {
    ...env,
    HEADROOM_SKIP_UPSTREAM_CHECK: '1',
    HEADROOM_TELEMETRY: 'off',
    HEADROOM_BEACON: 'off',
    DO_NOT_TRACK: '1',
    HEADROOM_COMPRESSION_CACHE_MB: '16',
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
function detach(command: string, args: string[], env: NodeJS.ProcessEnv, logName: string): { pid?: number; log: string } {
  const log = path.join(litellmDir(), `${logName}.log`);
  mkdirSync(litellmDir(), { recursive: true });
  const fd = openSync(log, 'w');
  const child = spawn(command, args, { detached: true, stdio: ['ignore', fd, fd], env });
  closeSync(fd);
  child.unref();
  // A spawn failure surfaces as exitCode; the readiness wait reports it once, not twice.
  child.on('error', () => {});
  return { pid: child.pid, log };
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

export async function startStack(): Promise<StackResult> {
  const settings = litellmGatewaySettings();
  if (!existsSync(settings.configFile)) {
    return { ok: false, detail: `no LiteLLM config at ${settings.configFile}; write one with: tersio litellm init` };
  }
  const problems = validateGatewayConfig(readFileSync(settings.configFile, 'utf8'), settings.compressorPort);
  if (problems.length > 0) return { ok: false, detail: problems.join('; ') };

  const existing = readGatewayState();
  if (existing && ownedNow(existing.gateway) && ownedNow(existing.compressor)) {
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
  const headroom = resolveHeadroomBinary();
  if (!headroom)
    return { ok: false, detail: 'Headroom binary not found on PATH; the guardrail would have no compressor' };

  const compressor = detach(
    headroom,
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
      detail: `the compressor did not answer on 127.0.0.1:${settings.compressorPort}${logTail(compressor.log)}`,
    };
  }

  // `uv tool run` keeps the proxy out of the Headroom env, whose LiteLLM is the SDK and cannot boot a proxy.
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
      detail: `the LiteLLM proxy did not answer on 127.0.0.1:${settings.port} (first run installs it; try again)${logTail(gateway.log)}`,
    };
  }

  writeState({
    startedAt: new Date().toISOString(),
    config: settings.configFile,
    gateway: { pid: gateway.pid!, port: settings.port },
    compressor: { pid: compressor.pid!, port: settings.compressorPort },
  });
  return {
    ok: true,
    detail: `gateway on 127.0.0.1:${settings.port}, compressor on 127.0.0.1:${settings.compressorPort}`,
  };
}

export async function stopStack(): Promise<StackResult> {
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
    if (!argvHasPort(processArgv(owned.pid), owned.port)) {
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
