// Headroom's runtime, not its configuration. A durable switch points an agent at the local proxy,
import type {ChildProcess} from 'node:child_process';
// so the proxy has to answer before the switch is written; otherwise the agent talks to a dead port.
import {execFileSync, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import type {HeadroomUpstreams} from './headroom-proxy.ts';
import {
    HEADROOM_PUBLIC_UPSTREAM,
    HEADROOM_UPSTREAM_ENV,
    HEADROOM_UPSTREAM_FLAG,
    headroomProxyPort,
    headroomProxyUrl,
    ompRoutedModelsFiles,
    UPSTREAM_DIALECTS,
    upstreamEntries,
    upstreamMismatches,
} from './headroom-proxy.ts';
import {homeDir, tersioHome} from './utils.ts';

export { headroomProxyPort, headroomProxyUrl };

/** The wait window, read per call so a test or a wrapper can shorten it. */
function proxyWaitMs(): number {
  const configured = Number(process.env.TERSIO_HEADROOM_WAIT_MS ?? '');
  return Number.isFinite(configured) && configured > 0 ? configured : 20_000;
}

export interface HeadroomRuntimeResult {
  ok: boolean;
  detail: string;
}

/** One health request; a busy proxy can miss a single 1.5s window under load. */
async function proxyAnswers(): Promise<boolean> {
  try {
    const res = await fetch(new URL('/readyz', headroomProxyUrl()), {
      signal: AbortSignal.timeout(1_500),
      headers: { accept: 'application/json' },
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** True when headroom's own health endpoint answers, which means traffic has somewhere to go. */
export async function headroomRuntimeUp(): Promise<boolean> {
  if (await proxyAnswers()) return true;
  await new Promise((resolve) => setTimeout(resolve, 400));
  return proxyAnswers();
}

/**
 * Every live `headroom proxy` process. Each copy holds hundreds of megabytes, and only the one on
 * this port serves the agents, so the list is what a stray is measured against.
 */
function parsePids(text: string): number[] {
  return text
    .split(/\r?\n/)
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isSafeInteger(pid) && pid > 0);
}

export function headroomProxyPids(port?: number): number[] {
  const pids = inspectHeadroomProxyPids() ?? [];
  // Port filtering describes a process; it does not establish ownership.
  return port === undefined ? pids : pids.filter((pid) => proxyPortOf(currentProxyArgv(pid)) === port);
}

/** The value of one flag in an argv, in `--flag value` or `--flag=value` form, or undefined when absent. */
function flagValue(args: string[], flag: string): string | undefined {
  for (let at = args.length - 1; at >= 0; at -= 1) {
    if (args[at] === flag) return args[at + 1];
    if (args[at]!.startsWith(`${flag}=`)) return args[at]!.slice(flag.length + 1);
  }
  return undefined;
}

/**
 * The upstreams the running proxy was started with, read from its live argv and environment,
 * not the saved deployment. A dialect whose flag and environment are absent is left out only when
 * headroom's public default is provable. Null when the effective upstream cannot be read safely.
 */
export function liveHeadroomUpstreams(
  port: number = headroomProxyPort(),
  required: readonly (keyof HeadroomUpstreams)[] = UPSTREAM_DIALECTS,
): HeadroomUpstreams | null {
  const pids = inspectHeadroomProxyPids();
  if (pids === null) return null;
  let live: HeadroomUpstreams | null = null;
  for (const pid of pids) {
    const args = currentProxyArgv(pid);
    const processPort = proxyPortOf(args);
    if (args === null || processPort === null) return null;
    if (processPort !== port) continue;
    const current: HeadroomUpstreams = {};
    let env: Record<string, string> | undefined;
    for (const dialect of required) {
      let url = flagValue(args, HEADROOM_UPSTREAM_FLAG[dialect]);
      if (!url) {
        if (process.platform !== 'linux') return null;
        try {
          env ??= Object.fromEntries(
            readFileSync(`/proc/${pid}/environ`, 'utf8')
              .split('\0')
              .filter(Boolean)
              .map((entry) => {
                const at = entry.indexOf('=');
                return [entry.slice(0, at), entry.slice(at + 1)];
              }),
          );
        } catch {
          return null;
        }
        url =
          env[HEADROOM_UPSTREAM_ENV[dialect]] || (dialect === 'anthropic' ? env.ANTHROPIC_FOUNDRY_BASE_URL : undefined);
        if (!url && dialect === 'anthropic') {
          const openai =
            flagValue(args, HEADROOM_UPSTREAM_FLAG.openai) || env.OPENAI_TARGET_API_URL || 'https://api.openai.com';
          try {
            if (
              new URL(openai).origin !== 'https://api.openai.com' ||
              env.GITHUB_COPILOT_API_URL ||
              env.GITHUB_COPILOT_PROXY_URL
            )
              return null;
          } catch {
            return null;
          }
        }
      }
      if (url && sensitiveUpstream(url)) return null;
      if (url) current[dialect] = url;
    }
    if (live && UPSTREAM_DIALECTS.some((dialect) => live![dialect] !== current[dialect])) return null;
    live = current;
  }
  return live;
}

const WINDOWS_PROXY_FILTER =
  "($_.Name -like 'python*' -or $_.Name -ieq 'headroom.exe') -and ($null -eq $_.CommandLine -or ($_.CommandLine -like '*headroom*' -and $_.CommandLine -like '*proxy*'))";

/**
 * Every live `headroom proxy` process, whatever port it serves. `pgrep -f` matches both the
 * console-script launcher and `python -m headroom.cli`; the interpreter check excludes shells.
 */
export function inspectHeadroomProxyPids(): number[] | null {
  try {
    if (process.platform === 'win32') {
      const script = `$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -Filter "Name LIKE 'python%' OR Name = 'headroom.exe'" | Where-Object { ${WINDOWS_PROXY_FILTER} } | ForEach-Object { $_.ProcessId }`;
      const candidates = parsePids(
        execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
          encoding: 'utf8',
          timeout: 8_000,
          windowsHide: true,
        }),
      );
      const pids: number[] = [];
      for (const pid of candidates) {
        const argv = proxyArgvOf(pid);
        if (argv === null) {
          try {
            process.kill(pid, 0);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') continue;
          }
          return null;
        }
        if (isWindowsProxyArgv(argv)) pids.push(pid);
      }
      return pids;
    }
    const matches = parsePids(
      execFileSync('pgrep', ['-f', 'headroom(\\.cli)? proxy'], { encoding: 'utf8', timeout: 3_000 }),
    );
    const pids: number[] = [];
    for (const pid of matches) {
      const python = isPythonProcess(pid);
      if (python === null) {
        try {
          process.kill(pid, 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') continue;
        }
        return null;
      }
      if (python) pids.push(pid);
    }
    return pids;
  } catch (error) {
    return process.platform !== 'win32' && error instanceof Error && 'status' in error && error.status === 1
      ? []
      : null;
  }
}

/** Match the Python launcher in argv: `ps comm` reports `headroom` for console-script processes. */
function isPythonArgv(argv: string[]): boolean {
  const command = argv.join(' ');
  return /(?:^|\/)python(?:\d+(?:\.\d+)*)?(?=\s)/i.test(command) && /headroom(?:\.cli)? proxy/.test(command);
}

function isPythonProcess(pid: number): boolean | null {
  const argv = proxyArgvOf(pid);
  return argv === null ? null : isPythonArgv(argv);
}

function isWindowsProxyArgv(argv: string[]): boolean {
  const executable = argv[0]?.split(/[\\/]/).at(-1)?.toLowerCase();
  if (executable === 'headroom.exe') return argv[1] === 'proxy';
  if (!/^python(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(executable ?? '')) return false;
  return (
    (argv[1] === '-m' && (argv[2] === 'headroom.cli' || argv[2] === 'headroom') && argv[3] === 'proxy') ||
    (/(?:^|[\\/])headroom(?:\.exe)?$/i.test(argv[1] ?? '') && argv[2] === 'proxy')
  );
}

/** Split a Windows process command line using the argument quoting rules of the C runtime. */
function windowsArgv(command: string): string[] | null {
  const args: string[] = [];
  let i = 0;
  while (i < command.length) {
    while (command[i] === ' ' || command[i] === '\t') i += 1;
    if (i === command.length) break;
    let arg = '';
    let quoted = false;
    while (i < command.length) {
      let slashes = 0;
      while (command[i] === '\\') {
        slashes += 1;
        i += 1;
      }
      if (command[i] === '"') {
        arg += '\\'.repeat(Math.floor(slashes / 2));
        if (slashes % 2) arg += '"';
        else if (quoted && command[i + 1] === '"') {
          arg += '"';
          i += 1;
        } else quoted = !quoted;
        i += 1;
      } else {
        arg += '\\'.repeat(slashes);
        if (i === command.length || (!quoted && (command[i] === ' ' || command[i] === '\t'))) break;
        arg += command[i++];
      }
    }
    if (quoted) return null;
    args.push(arg);
  }
  return args.length > 0 ? args : null;
}

/**
 * The argv of one proxy process. `verified` is false when the inspection itself failed (a denied read, a missing tool,
 * a timeout), so a null argv then says nothing about what the process is; true with null means no such proxy.
 */
function inspectProxyArgv(pid: number): { argv: string[] | null; verified: boolean } {
  try {
    if (process.platform === 'linux') {
      let command: string;
      try {
        command = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      } catch (error) {
        return { argv: null, verified: (error as NodeJS.ErrnoException).code === 'ENOENT' };
      }
      if (!command) return { argv: null, verified: true };
      const args = command.split('\u0000');
      if (args.at(-1) === '') args.pop();
      return { argv: args, verified: true };
    }
    if (process.platform === 'win32') {
      const script = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' | Where-Object { ${WINDOWS_PROXY_FILTER} } | ForEach-Object { $_.CommandLine }`;
      const command = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        timeout: 8_000,
        windowsHide: true,
      }).trimEnd();
      return { argv: windowsArgv(command), verified: true };
    }
    const command = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 3_000,
    }).trim();
    return { argv: command ? command.split(/\s+/) : null, verified: true };
  } catch (error) {
    // `ps -p` exits 1 for a pid that does not exist; any other failure leaves the process unidentified.
    return { argv: null, verified: (error as { status?: unknown }).status === 1 };
  }
}

/** The argv of one proxy process, or null when this platform will not say. */
function proxyArgvOf(pid: number): string[] | null {
  return inspectProxyArgv(pid).argv;
}

/** Recheck identity after discovery in case the PID exited and was reused. */
function currentProxyArgv(pid: number): string[] | null {
  const argv = proxyArgvOf(pid);
  return argv && isProxyArgv(argv) ? argv : null;
}

function isProxyArgv(argv: string[]): boolean {
  return process.platform === 'win32' ? isWindowsProxyArgv(argv) : isPythonArgv(argv);
}

/** 'unknown' when the inspection failed: such a process is neither cleared nor condemned. */
function proxyIdentity(pid: number): 'proxy' | 'other' | 'unknown' {
  const { argv, verified } = inspectProxyArgv(pid);
  if (!verified) return 'unknown';
  return argv && isProxyArgv(argv) ? 'proxy' : 'other';
}

/** The `--port` a proxy process was started with, or null when its argv does not say. */
function proxyPortOf(argv: string[] | null): number | null {
  const value = argv && flagValue(argv, '--port');
  const port = value && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

/** Session-gateway children live beside the durable proxy; one file per child pid, holding its owner's pid. */
function sessionChildDir(): string {
  return path.join(tersioHome(), 'headroom-session-children');
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** A process's start time: the one cheap value that tells a reused pid from the original. Linux reads clock ticks since boot, macOS and the BSDs ask `ps`; Windows has no cheap source (null). */
function processStartTime(pid: number): string | null {
  if (process.platform === 'win32') return null;
  if (process.platform !== 'linux') {
    try {
      const started = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 3_000,
        env: { ...process.env, LC_ALL: 'C' },
      }).trim();
      return started || null;
    } catch {
      return null;
    }
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The command name is parenthesised and may hold spaces; the fields after it start at the state (field 3).
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch {
    return null;
  }
}

/** `pid`, or `pid:start` where the start time is readable, so a pid a later process reuses is not mistaken for its owner. */
function ownerToken(pid: number): string {
  const start = processStartTime(pid);
  return start ? `${pid}:${start}` : String(pid);
}

/** False when the owner exited, or when its pid now belongs to another process (a recorded start time that no longer matches). */
function ownerAlive(token: string): boolean {
  // The start time may hold colons itself (macOS `ps lstart`): only the first one separates the pid.
  const text = token.trim();
  const colon = text.indexOf(':');
  const pidText = colon === -1 ? text : text.slice(0, colon);
  const start = colon === -1 ? undefined : text.slice(colon + 1);
  const pid = Number(pidText);
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  if (!pidAlive(pid)) return false;
  if (!start) return true;
  const now = processStartTime(pid);
  return now === null || now === start;
}

export function registerSessionGatewayChild(pid: number): void {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  const dir = sessionChildDir();
  try {
    // A pre-release build kept one file of pids here. Those pids are not provably ours: the file goes, nothing is killed.
    if (statSync(dir, { throwIfNoEntry: false })?.isDirectory() === false) rmSync(dir, { force: true });
    mkdirSync(dir, { recursive: true });
    // Line 1: the owner. Line 2: the child's own start time, so a later force kill can tell a reused pid from this child.
    const start = processStartTime(pid);
    writeFileSync(path.join(dir, String(pid)), `${ownerToken(process.pid)}${start ? `\n${start}` : ''}`);
  } catch {
    /* an unrecorded child can only make a later start refuse, never kill anything */
  }
}

export function unregisterSessionGatewayChild(pid: number): void {
  try {
    rmSync(path.join(sessionChildDir(), String(pid)), { force: true });
  } catch {
    /* already gone */
  }
}

/**
 * Pids of session children this machine started, and which of them were just told to stop. A dead child's entry is
 * dropped. A child whose owner has exited is an orphan: it is stopped when its argv names a headroom proxy, and its
 * entry stays (listed as ours) until the child is gone, so a child that ignores the signal is still tracked. An entry
 * that names no owner, or whose child could not be inspected, is listed while its child lives and never killed.
 */
function scanSessionChildren(): { ours: number[]; terminated: Array<{ pid: number; start: string | null }> } {
  const dir = sessionChildDir();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return { ours: [], terminated: [] };
  }
  const ours: number[] = [];
  const terminated: Array<{ pid: number; start: string | null }> = [];
  for (const name of names) {
    const pid = Number(name);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    const entry = path.join(dir, name);
    if (pidAlive(pid)) {
      let owner = '';
      let recordedStart: string | null = null;
      try {
        const [first = '', second = ''] = readFileSync(entry, 'utf8').split('\n');
        owner = first;
        recordedStart = second.trim() || null;
      } catch {
        /* unreadable: no owner */
      }
      if (!owner.trim() || ownerAlive(owner)) {
        ours.push(pid);
        continue;
      }
      const startNow = processStartTime(pid);
      // The pid now belongs to a process that started after the child we recorded: the entry is stale, nothing is signalled.
      if (recordedStart !== null && startNow !== null && startNow !== recordedStart) {
        try {
          rmSync(entry, { force: true });
        } catch {
          /* the next read retries */
        }
        continue;
      }
      const identity = proxyIdentity(pid);
      if (identity === 'unknown') {
        // Unverifiable is not foreign: the entry stays and the child counts as ours.
        ours.push(pid);
        continue;
      }
      if (identity === 'proxy') {
        try {
          process.kill(pid, 'SIGTERM');
          ours.push(pid);
          terminated.push({ pid, start: recordedStart ?? startNow });
        } catch {
          /* exited meanwhile */
        }
        continue;
      }
    }
    try {
      rmSync(entry, { force: true });
    } catch {
      /* the next read retries */
    }
  }
  return { ours, terminated };
}

export function sessionGatewayChildPids(): number[] {
  return scanSessionChildren().ours;
}

const REAP_GRACE_MS = 3_000;

/** Polls until none of `pids` is alive or `budget` ms pass; the ones still alive. */
async function waitGone(pids: number[], budget: number): Promise<number[]> {
  const deadline = Date.now() + budget;
  let left = pids.filter(pidAlive);
  while (left.length > 0 && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    left = left.filter(pidAlive);
  }
  return left;
}

/**
 * Stops the children of dead sessions and waits until they are gone: a child that outlives the grace period is
 * killed outright, so the port and the memory it held are free when this returns.
 */
export async function reapSessionGatewayOrphans(): Promise<void> {
  const { terminated } = scanSessionChildren();
  if (terminated.length === 0) return;
  const starts = new Map(terminated.map(({ pid, start }) => [pid, start]));
  const stubborn = await waitGone([...starts.keys()], REAP_GRACE_MS);
  for (const pid of stubborn) {
    // The pid may have been reused during the wait: only the very process that was told to stop is killed. Without a
    // readable start time there is no way to tell, so it is left alone.
    const start = starts.get(pid) ?? null;
    if (start === null || processStartTime(pid) !== start || currentProxyArgv(pid) === null) continue;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* exited meanwhile */
    }
  }
  await waitGone(stubborn, 1_000);
  // Entries of the children that are gone now go too.
  scanSessionChildren();
}

interface DeploymentProfile {
  profile: string;
  updated: string;
  proxyArgs: string[];
  baseEnv: NodeJS.ProcessEnv;
  manifestFile: string;
}

/** Deployment profiles that already own this port, newest first. */
function deploymentProfiles(port: number): DeploymentProfile[] {
  const dir = path.join(homeDir(), '.headroom', 'deploy');
  if (!existsSync(dir)) return [];
  const found: DeploymentProfile[] = [];
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(dir, entry.name, 'manifest.json');
      if (!existsSync(file)) continue;
      try {
        const manifest = JSON.parse(readFileSync(file, 'utf8')) as {
          profile?: unknown;
          port?: unknown;
          updated_at?: unknown;
          proxy_args?: unknown;
          base_env?: unknown;
        };
        if (manifest.port !== port) continue;
        const args = Array.isArray(manifest.proxy_args)
          ? manifest.proxy_args.filter((arg): arg is string => typeof arg === 'string')
          : [];
        const baseEnv: NodeJS.ProcessEnv = {};
        if (manifest.base_env && typeof manifest.base_env === 'object' && !Array.isArray(manifest.base_env)) {
          for (const [name, value] of Object.entries(manifest.base_env)) {
            if (typeof value === 'string') baseEnv[name] = value;
          }
        }
        found.push({
          profile:
            typeof manifest.profile === 'string' && manifest.profile.trim() !== '' ? manifest.profile : entry.name,
          updated: typeof manifest.updated_at === 'string' ? manifest.updated_at : '',
          proxyArgs: args,
          baseEnv,
          manifestFile: file,
        });
      } catch {
        /* a partial manifest is not a deployment we can start */
      }
    }
  } catch {
    return [];
  }
  return found.toSorted((a, b) => b.updated.localeCompare(a.updated));
}

/** Replace one flag and its value, or append it when absent. */
function withFlag(args: string[], flag: string, value: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag) {
      i += 1;
      continue;
    }
    if (args[i]!.startsWith(`${flag}=`)) continue;
    out.push(args[i]!);
  }
  out.push(flag, value);
  return out;
}

function sensitiveUpstream(url: string): boolean {
  try {
    const parsed = new URL(url);
    return !!(parsed.username || parsed.password || parsed.search || parsed.hash);
  } catch {
    return /[?#@]/.test(url);
  }
}

/** The measured floor of a running proxy; below this a machine cannot carry it. */
const HEADROOM_FLOOR_MB = 320;

/**
 * Total physical memory in MB, or null when the platform will not say. A machine that cannot carry
 * the proxy should not be handed a 320MB daemon it never asked for.
 */
function totalMemoryMb(): number | null {
  try {
    if (process.platform === 'darwin') {
      const bytes = Number(execFileSync('sysctl', ['-n', 'hw.memsize'], { encoding: 'utf8', timeout: 3_000 }).trim());
      return Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes / 1048576) : null;
    }
    if (process.platform === 'linux') {
      const text = readFileSync('/proc/meminfo', 'utf8');
      const kb = Number(text.match(/^MemTotal:\s+(\d+)\s+kB/m)?.[1] ?? '');
      return Number.isFinite(kb) && kb > 0 ? Math.round(kb / 1024) : null;
    }
    if (process.platform === 'win32') {
      const out = execFileSync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory'],
        { encoding: 'utf8', timeout: 8_000, windowsHide: true },
      );
      const bytes = Number(out.trim());
      return Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes / 1048576) : null;
    }
  } catch {
    /* an unreadable total is not a refusal */
  }
  return null;
}

/**
 * A machine too small for the proxy is told so instead of being given one. Under 2GB the daemon is a
 * sixth of RAM before the agent runs, so the default is off and the reason is the measured floor.
 */
export function headroomFitsMachine(): { fits: boolean; detail: string; totalMb: number | null } {
  // An operator who knows their machine overrides the guess; the floor is still printed.
  if (process.env.TERSIO_HEADROOM_FORCE === '1')
    return { fits: true, detail: 'forced on by TERSIO_HEADROOM_FORCE', totalMb: totalMemoryMb() };
  const totalMb = totalMemoryMb();
  if (totalMb === null) return { fits: true, detail: 'memory size unknown, so the proxy is allowed', totalMb };
  return {
    fits: totalMb >= 2048,
    detail:
      totalMb >= 2048
        ? `${totalMb}MB total memory carries a ${HEADROOM_FLOOR_MB}MB proxy`
        : `${totalMb}MB total memory is too small for a ${HEADROOM_FLOOR_MB}MB proxy`,
    totalMb,
  };
}

/**
 * The bundled Kompress ONNX model costs about 326MB, and it loads at startup whether or not a turn ever
 * reaches it: measured on this machine, footprint falls from 600MB to 274MB with it off, and threads from
 * 23 to 9. The work is largely done by the cheaper engines that stay on: Code-Aware AST compression,
 * the compression cache, and CCR. One of 131 learned patterns had routed through Kompress, so the default
 * trades a model almost never used for a footprint every user pays. An explicit flag still wins.
 */
const HEADROOM_MEMORY_DEFAULTS: ReadonlyArray<{ flag: string; value: string; unless: readonly string[] }> = [
  // Turning the model back on is the opposite flag, so it has to count as "already chosen".
  { flag: '--disable-kompress', value: '', unless: ['--disable-kompress', '--enable-kompress'] },
  // Both poll a remote nobody reads here: a subscription usage request every 300s, and a tray icon.
  { flag: '--no-subscription-tracking', value: '', unless: ['--subscription-tracking'] },
  { flag: '--no-tray', value: '', unless: ['--tray'] },
];

/**
 * Environment the proxy is started with. These are env-only: headroom reads each one before it binds.
 *
 * The beacon uploads anonymous compression stats to Headroom Labs and is ON unless told otherwise, so
 * it is turned off here along with the local telemetry file. The eager preload loads Magika and eight
 * tree-sitter parsers at startup for content that may never arrive; measured, skipping it saves 34MB.
 * The two cache bounds cap growth: the defaults allow 500 sessions with 10k entries each.
 */
const HEADROOM_MEMORY_ENV: Readonly<Record<string, string>> = {
  HEADROOM_TELEMETRY: 'off',
  HEADROOM_BEACON: 'off',
  DO_NOT_TRACK: '1',
  HEADROOM_EAGER_PRELOAD_TIMEOUT_SECONDS: '0',
  HEADROOM_COMPRESSION_CACHE_MB: '16',
  HEADROOM_COMPRESSION_CACHE_MAX_SESSIONS: '50',
};

/** The profile's environment, with requested upstreams and privacy bounds taking precedence. */
function proxyEnv(baseEnv: NodeJS.ProcessEnv, upstreams: HeadroomUpstreams): NodeJS.ProcessEnv {
  const env = { ...process.env, ...baseEnv, ...HEADROOM_MEMORY_ENV };
  for (const [dialect, url] of upstreamEntries(upstreams)) env[HEADROOM_UPSTREAM_ENV[dialect]] = url;
  return env;
}

/**
 * Drops both telemetry switches and appends the opt-out. The environment alone cannot win: headroom
 * maps the `--telemetry` flag onto `HEADROOM_TELEMETRY=on` after it reads the environment, so a saved
 * deployment that opted in would stay opted in. Fail-closed, the same way headroom resolves both flags.
 */
export function withoutTelemetry(args: string[]): string[] {
  return [...args.filter((arg) => arg !== '--telemetry' && arg !== '--no-telemetry'), '--no-telemetry'];
}

/** Adds a bound only when the deployment has not already chosen, either way, so an explicit choice wins. */
function withDefaultFlag(args: string[], flag: string, value: string, unless: readonly string[]): string[] {
  const present = unless.some((name) => args.some((arg) => arg === name || arg.startsWith(`${name}=`)));
  if (present) return args;
  return value === '' ? [...args, flag] : [...args, flag, value];
}

/** Reuse the deployment's own flags, so a fallback start keeps its mode, backend, and limits. */
export function proxyArgsForDeployment(proxyArgs: string[], port: number, upstreams: HeadroomUpstreams = {}): string[] {
  let base = proxyArgs.length ? [...proxyArgs] : ['--host', '127.0.0.1', '--port', String(port)];
  for (let i = 0; i < base.length; i += 1) {
    if (base[i] === '--port' && i + 1 < base.length) base[i + 1] = String(port);
    else if (base[i].startsWith('--port=')) base[i] = `--port=${port}`;
  }
  if (!base.some((arg) => arg === '--port' || arg.startsWith('--port='))) base.push('--port', String(port));
  if (!base.some((arg) => arg === '--host' || arg.startsWith('--host='))) base.push('--host', '127.0.0.1');
  for (const [dialect, url] of upstreamEntries(upstreams)) base = withFlag(base, HEADROOM_UPSTREAM_FLAG[dialect], url);
  for (const bound of HEADROOM_MEMORY_DEFAULTS) base = withDefaultFlag(base, bound.flag, bound.value, bound.unless);
  return base;
}

/** Keep requested upstreams in the deployment so its persistent routes survive a restart. */
function configureDeployment(entry: DeploymentProfile, upstreams: HeadroomUpstreams): boolean {
  try {
    const manifest = JSON.parse(readFileSync(entry.manifestFile, 'utf8')) as Record<string, unknown>;
    const before = JSON.stringify(manifest);
    const baseEnv =
      manifest.base_env && typeof manifest.base_env === 'object' ? (manifest.base_env as Record<string, string>) : {};
    let args = entry.proxyArgs;
    for (const [dialect, url] of upstreamEntries(upstreams)) {
      baseEnv[HEADROOM_UPSTREAM_ENV[dialect]] = url;
      entry.baseEnv[HEADROOM_UPSTREAM_ENV[dialect]] = url;
      args = withFlag(args, HEADROOM_UPSTREAM_FLAG[dialect], url);
    }
    manifest.base_env = baseEnv;
    manifest.proxy_args = args;
    entry.proxyArgs = args;
    if (before === JSON.stringify(manifest)) return false;
    writeFileSync(entry.manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** `headroom init` rebuilds its manifest without upstreams, so they are saved again after it runs. */
export function saveDeploymentUpstreams(upstreams: HeadroomUpstreams, port: number = headroomProxyPort()): void {
  if (upstreamEntries(upstreams).some(([, url]) => sensitiveUpstream(url))) return;
  for (const entry of deploymentProfiles(port)) configureDeployment(entry, upstreams);
}

async function waitForRuntime(): Promise<boolean> {
  const deadline = Date.now() + proxyWaitMs();
  while (Date.now() < deadline) {
    if (await headroomRuntimeUp()) return true;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}

/**
 * Start the proxy directly, not through `install start`. That command leaves a second Python
 * process running the profile for the life of the proxy, and it costs about 82MB to forward a
 * start. Reuse each profile's flags and environment; privacy bounds apply only to the new process.
 */
async function startRuntime(bin: string, upstreams: HeadroomUpstreams = {}): Promise<HeadroomRuntimeResult> {
  const port = headroomProxyPort();
  const profiles = deploymentProfiles(port);
  if (upstreamEntries(upstreams).length > 0) {
    for (const entry of profiles) configureDeployment(entry, upstreams);
  }
  for (const entry of profiles.length ? profiles : [undefined]) {
    const env = proxyEnv(entry?.baseEnv ?? {}, upstreams);
    let args = proxyArgsForDeployment(entry?.proxyArgs ?? [], port, upstreams);
    for (const dialect of UPSTREAM_DIALECTS) {
      const url = env[HEADROOM_UPSTREAM_ENV[dialect]];
      if (url && !sensitiveUpstream(url) && !flagValue(args, HEADROOM_UPSTREAM_FLAG[dialect])) {
        args = withFlag(args, HEADROOM_UPSTREAM_FLAG[dialect], url);
      }
    }
    // An explicit flag is the only upstream macOS and Windows can read back from a running proxy.
    const openaiUrl = flagValue(args, HEADROOM_UPSTREAM_FLAG.openai) || env[HEADROOM_UPSTREAM_ENV.openai] || '';
    const impliedAnthropic =
      !!(env.ANTHROPIC_FOUNDRY_BASE_URL || env.GITHUB_COPILOT_API_URL || env.GITHUB_COPILOT_PROXY_URL) ||
      /githubcopilot\.com/i.test(openaiUrl);
    for (const dialect of UPSTREAM_DIALECTS) {
      if (flagValue(args, HEADROOM_UPSTREAM_FLAG[dialect]) || env[HEADROOM_UPSTREAM_ENV[dialect]]) continue;
      if (dialect === 'anthropic' && impliedAnthropic) continue;
      args = withFlag(args, HEADROOM_UPSTREAM_FLAG[dialect], HEADROOM_PUBLIC_UPSTREAM[dialect]);
    }
    args = withoutTelemetry(args);
    if (
      args.some((arg, index) =>
        UPSTREAM_DIALECTS.some((dialect) => {
          const flag = HEADROOM_UPSTREAM_FLAG[dialect];
          const url =
            arg === flag ? args[index + 1] : arg.startsWith(`${flag}=`) ? arg.slice(flag.length + 1) : undefined;
          return url && sensitiveUpstream(url);
        }),
      )
    ) {
      return {
        ok: false,
        detail:
          'a Headroom upstream URL contains credentials or query parameters and cannot be passed in process arguments',
      };
    }
    let spawnFailure = '';
    let child: ChildProcess;
    try {
      child = spawn(bin, ['proxy', ...args], {
        detached: true,
        stdio: 'ignore',
        cwd: homeDir(),
        env,
      });
      // A missing binary reports through the error event, not a throw; without this it crashes the caller.
      child.on('error', (e: Error) => {
        spawnFailure = e.message;
      });
      child.unref();
    } catch (e) {
      return { ok: false, detail: (e as Error).message };
    }
    if (await waitForRuntime()) {
      return { ok: true, detail: 'headroom proxy started' };
    }
    if (spawnFailure) return { ok: false, detail: spawnFailure };
    if (child.exitCode === null && child.signalCode === null) {
      return { ok: false, detail: `a headroom proxy on ${headroomProxyUrl()} has not answered and was left running` };
    }
    const running = inspectHeadroomProxyPids();
    if (running === null) return { ok: false, detail: 'cannot inspect running headroom proxies safely' };
    if (running.length > 0) {
      return { ok: false, detail: `a headroom proxy on ${headroomProxyUrl()} has not answered and was left running` };
    }
  }
  // The launcher can override inherited privacy settings via the manifest or a supervisor, and can write the manifest.
  const reason = profiles.length
    ? '; supervisor recovery skipped: telemetry and beacon opt-outs cannot be enforced safely'
    : '';
  return { ok: false, detail: `headroom did not answer on ${headroomProxyUrl()}${reason}` };
}

const START_LOCK_STALE_MS = 30_000;

/**
 * One start at a time, across processes. Several agents launch together at login; without this, each
 * one reaps and starts, and headroom's deployment manager answers a busy port with a second proxy.
 */
function startLockFile(): string {
  return path.join(tersioHome(), 'headroom-start.lock');
}

function startLockOwnerIsAlive(file: string): boolean {
  let pid: number;
  try {
    pid = Number(readFileSync(file, 'utf8').split(':', 1)[0]);
  } catch {
    return false;
  }
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

function acquireStartLock(): string | null {
  const file = startLockFile();
  // The data home may not exist yet on a first run; `wx` above would fail with ENOENT and read as held.
  try {
    mkdirSync(path.dirname(file), { recursive: true });
  } catch {
    /* the write below reports the real problem */
  }
  const owner = `${process.pid}:${randomUUID()}`;
  try {
    writeFileSync(file, owner, { flag: 'wx' });
    return owner;
  } catch {
    /* held */
  }
  try {
    if (Date.now() - statSync(file).mtimeMs > START_LOCK_STALE_MS && !startLockOwnerIsAlive(file)) {
      const reclaimFile = `${file}.reclaim`;
      const reclaimOwner = `${process.pid}:${randomUUID()}`;
      const reclaimTemp = `${reclaimFile}.${randomUUID()}`;
      let ownsReclaimTemp = false;
      try {
        mkdirSync(reclaimTemp);
        ownsReclaimTemp = true;
        writeFileSync(path.join(reclaimTemp, 'owner'), reclaimOwner, { flag: 'wx' });
        if (existsSync(reclaimFile)) {
          rmSync(reclaimTemp, { recursive: true, force: true });
          return null;
        }
        renameSync(reclaimTemp, reclaimFile);
        ownsReclaimTemp = false;
      } catch {
        if (ownsReclaimTemp) rmSync(reclaimTemp, { recursive: true, force: true });
        // shortcut: an orphaned gate blocks recovery; remove it only after confirming no reclaimer remains.
        return null;
      }
      try {
        // Recheck under the gate; another contender may have replaced the stale lock already.
        if (Date.now() - statSync(file).mtimeMs <= START_LOCK_STALE_MS || startLockOwnerIsAlive(file)) return null;
        rmSync(file, { force: true });
        writeFileSync(file, owner, { flag: 'wx' });
        return owner;
      } finally {
        try {
          if (readFileSync(path.join(reclaimFile, 'owner'), 'utf8') === reclaimOwner)
            rmSync(reclaimFile, { recursive: true, force: true });
        } catch {
          /* a failed cleanup remains fail-closed */
        }
      }
    }
  } catch {
    /* vanished between the two calls: try once more */
  }
  return null;
}

function releaseStartLock(owner: string): void {
  const file = startLockFile();
  try {
    if (readFileSync(file, 'utf8') === owner) rmSync(file, { force: true });
  } catch {
    /* already gone or owned by another start */
  }
}

/** Hold the start lock while removing Headroom so another Tersio process cannot start it mid-removal. */
export async function withHeadroomRuntimeLock<T>(work: () => Promise<T>): Promise<T | undefined> {
  const owner = acquireStartLock();
  if (owner === null) return undefined;
  try {
    return await work();
  } finally {
    releaseStartLock(owner);
  }
}

function readyRuntime(upstreams: HeadroomUpstreams, detail: string): HeadroomRuntimeResult {
  // The saved deployment says nothing about what the running process forwards, so only its live process information counts.
  if (!upstreams.openai && !upstreams.anthropic) return { ok: true, detail };
  const live = liveHeadroomUpstreams(
    headroomProxyPort(),
    upstreamEntries(upstreams).map(([dialect]) => dialect),
  );
  if (live && upstreamMismatches(upstreams, live).length === 0) return { ok: true, detail };
  // The caller names no restart, so the message carries the one action that clears the refusal.
  return {
    ok: false,
    detail: live
      ? 'the running Headroom forwards other upstreams, so this agent was left unrouted — inspect the proxy before changing its configuration'
      : 'the running Headroom upstreams could not be inspected, so this agent was left unrouted',
  };
}

function startupRouteBlock(): HeadroomRuntimeResult | null {
  try {
    if (ompRoutedModelsFiles().length === 0) return null;
    return { ok: false, detail: 'OMP still has Headroom proxy routes; restore those routes before starting the proxy' };
  } catch {
    return { ok: false, detail: 'cannot inspect OMP Headroom proxy routes safely' };
  }
}

/** True while a Tersio OMP session bridge answers on this port: its dashboard header is the identity. */
export async function tersioBridgeOn(port: number): Promise<boolean> {
  try {
    // `/` is outside the bridge's allowlist, so it answers 403 with its header itself, without
    // waiting for its Headroom child: a slow child cannot hide the bridge.
    const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(700) });
    const ours = res.headers.get('x-tersio-omp-dashboard') === '1';
    await res.body?.cancel();
    return ours;
  } catch {
    return false;
  }
}

/**
 * How a start treats the proxies already running: a session child is ours and irrelevant, a proxy on
 * another port is someone else's, and a proxy on this port may be mid-boot.
 */
export function classifyRunningProxies(
  pids: number[],
  port: number,
  sessionPids: Iterable<number>,
): { elsewhere: number[]; starting: number[] } {
  const session = new Set(sessionPids);
  const elsewhere: number[] = [];
  const starting: number[] = [];
  for (const pid of pids) {
    if (session.has(pid)) continue;
    const own = proxyPortOf(currentProxyArgv(pid));
    if (own === null) starting.push(pid);
    else if (own === port) starting.push(pid);
    else elsewhere.push(pid);
  }
  return { elsewhere, starting };
}

/** Start headroom's runtime once, or report why it could not answer. Concurrent starts use the same lock. */
export async function ensureHeadroomRuntime(
  bin: string,
  upstreams: HeadroomUpstreams = {},
): Promise<HeadroomRuntimeResult> {
  if (upstreamEntries(upstreams).some(([, url]) => sensitiveUpstream(url))) {
    return {
      ok: false,
      detail: 'a Headroom upstream URL contains credentials or query parameters and cannot be verified safely',
    };
  }
  if (await headroomRuntimeUp()) return readyRuntime(upstreams, 'headroom proxy already running');
  const blocked = startupRouteBlock();
  if (blocked) return blocked;
  const startLockOwner = acquireStartLock();
  if (startLockOwner === null) {
    const reclaim = `${startLockFile()}.reclaim`;
    if (existsSync(reclaim) && !startLockOwnerIsAlive(path.join(reclaim, 'owner'))) {
      return {
        ok: false,
        detail: `headroom recovery is blocked by ${reclaim}; verify no reclaimer is active before removing it`,
      };
    }
    // Another Tersio process is starting it: wait for that one instead of racing into a second proxy.
    return (await waitForRuntime())
      ? readyRuntime(upstreams, 'headroom proxy started by another tersio process')
      : { ok: false, detail: 'another tersio process is starting headroom' };
  }
  try {
    // Nothing answers on this port. A proxy that exists anyway is someone's (another port, another
    // tool), so it is never killed from here: starting a second one is what multiplies the memory.
    if (await headroomRuntimeUp()) return readyRuntime(upstreams, 'headroom proxy already running');
    const blockedAfterLock = startupRouteBlock();
    if (blockedAfterLock) return blockedAfterLock;
    const port = headroomProxyPort();
    const running = inspectHeadroomProxyPids();
    if (running === null) return { ok: false, detail: 'cannot inspect running headroom proxies safely' };
    // Only a proxy whose argv names a different port belongs to someone else. One on this port is
    // mid-boot: it takes about nine seconds to bind, and starting a second beside it doubles the memory.
    // A pid whose port cannot be read is not attributable, so it blocks a start as well.
    // A session-gateway child runs on its own random port by design: it is ours, not a stranger.
    const { elsewhere, starting } = classifyRunningProxies(running, port, sessionGatewayChildPids());
    if (elsewhere.length > 0) {
      return {
        ok: false,
        detail: `a headroom proxy is already running on another port — inspect it before starting one on ${headroomProxyUrl()}`,
      };
    }
    if (starting.length > 0) {
      return (await waitForRuntime())
        ? readyRuntime(upstreams, 'headroom proxy was already starting on this port')
        : { ok: false, detail: `a headroom proxy on ${headroomProxyUrl()} never answered` };
    }
    const result = await startRuntime(bin, upstreams);
    return result.ok ? readyRuntime(upstreams, result.detail) : result;
  } finally {
    releaseStartLock(startLockOwner);
  }
}
