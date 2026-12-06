// Session-only Headroom compressor. A dedicated child serves one private transport; this process
// owns it, and a host's provider-payload hook calls it without replacing providers. No route edits,
// no backups, and no knowledge of which host is asking.
import { execFile, execFileSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import type { IncomingMessage } from 'node:http';
import net from 'node:net';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { withResolvers } from './utils.ts';
import { headroomProxyPortClaimed, registerSessionGatewayChild, unregisterSessionGatewayChild } from './headroom-proxy.ts';

export interface SessionGateway {
  childPid: number;
  /** Compress through the owned child without exposing inference forwarding. */
  compress(payload: Record<string, unknown>, model: string, signal?: AbortSignal, sessionId?: string): Promise<Record<string, unknown>>;
  /** False once the child exited; requests already fail closed, and the caller may start a new gate. */
  alive?: () => boolean;
  openDashboard?(): Promise<string | undefined>;
  closeDashboard?(): Promise<void>;
  /** Close the gate and its child. Production leaves it open for the life of the process. */
  close(): Promise<void>;
}

export interface SessionGatewayResult {
  ok: boolean;
  detail: string;
  warning?: string;
  gateway?: SessionGateway;
}

export type ConnectionOwnership = 'owned' | 'unowned' | 'unverifiable';

export interface PortTuple {
  localAddress: string;
  localPort: number;
  remoteAddress: string;
  remotePort: number;
}

export interface SessionGatewayOptions {
  bin: string;
  /** Test seam; production OMP uses a private child transport. */
  transport?: 'uds' | 'tcp';
  /** Fixed TCP port; absent keeps the random port. */
  port?: number;
  /** Optional read-only dashboard listener, separate from the private child. */
  dashboardPort?: number;
  /** Port the dashboard moves to when a durable proxy start claims the dashboard port. */
  dashboardYieldPort?: number;
  /** Called with the new dashboard URL after that move. */
  onDashboardMoved?: (url: string) => void;
  /** Called when the move could not keep a dashboard listener, with the reason. */
  onDashboardWarning?: (detail: string) => void;
  /** Test seam for launching a script with an interpreter. */
  argsPrefix?: string[];
  readyTimeoutMs?: number;
  /** Test seam for the TCP four-tuple check. */
  ownershipCheck?: (info: PortTuple) => Promise<ConnectionOwnership>;
}


function childArgv(transport: 'uds' | 'tcp', target: string): string[] {
  const args = ['proxy', '--no-telemetry'];
  if (transport === 'uds') args.push('--uds', target);
  else args.push('--host', '127.0.0.1', '--port', target);
  return args;
}

/** A deterministic child: only the environment it needs, and none of Headroom's upstream overrides. */
function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^HEADROOM_/.test(key) && key !== 'HEADROOM_ALLOWED_BASE_URLS') continue;
    if (/^(OPENAI|ANTHROPIC|GEMINI|VERTEX|CLOUDCODE)_TARGET_/.test(key)) continue;
    env[key] = value;
  }
  env.HEADROOM_TELEMETRY = 'off';
  env.HEADROOM_BEACON = 'off';
  env.DO_NOT_TRACK = '1';
  env.HEADROOM_EAGER_PRELOAD_TIMEOUT_SECONDS = '0';
  // The actual upstream is selected per request; the default Anthropic probe is unrelated.
  env.HEADROOM_SKIP_UPSTREAM_CHECK = '1';
  env.HEADROOM_COMPRESSION_CACHE_MB = '16';
  env.HEADROOM_COMPRESSION_CACHE_MAX_SESSIONS = '50';
  return env;
}

function shortSocketDir(): string {
  const candidates = [os.tmpdir(), '/tmp'];
  for (const dir of candidates) {
    const target = path.join(dir, `tersio-headroom-${process.pid}-`);
    if (Buffer.byteLength(target) < 80) return target;
  }
  throw new Error('no temporary directory short enough for a Unix socket');
}

function requestReady(target: { socketPath: string } | { port: number }, timeoutMs = 1_000): Promise<boolean> {
  const { promise, resolve } = withResolvers<boolean>();
  {
    const req =
      'socketPath' in target
        ? http.get({ socketPath: target.socketPath, path: '/readyz', timeout: timeoutMs }, (res) => {
          res.resume();
          resolve(res.statusCode === 200);
        })
        : http.get({ host: '127.0.0.1', port: target.port, path: '/readyz', timeout: timeoutMs }, (res) => {
          res.resume();
          resolve(res.statusCode === 200);
        });
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  }
  return promise;
}

async function waitUntilReady(target: { socketPath: string } | { port: number }, child: ChildProcess, budgetMs: number): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return false;
    if (await requestReady(target)) return true;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

const IP_LITERAL = /^[0-9a-fA-F:.%]+$/;

function powershellQuote(value: string): string {
  return value.replace(/'/g, "''");
}

/**
 * Windows has no Unix socket. Prove the established connection belongs to the child before any byte
 * travels: exactly one matching four-tuple, and its owner is the child or a descendant. Anything else
 * — no PowerShell, a timeout, two matches, a vanished process — is unverifiable, and the gate closes.
 */
export async function windowsOwnershipCheck(
  info: PortTuple,
  childPid: number,
  run: (script: string) => Promise<string> = (script) =>
    new Promise((resolve, reject) => {
      execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 8_000, windowsHide: true }, (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      });
    }),
  platform: NodeJS.Platform = process.platform,
): Promise<ConnectionOwnership> {
  if (platform !== 'win32') return 'unverifiable';
  if (!Number.isSafeInteger(childPid) || childPid <= 0) return 'unverifiable';
  if (!IP_LITERAL.test(info.localAddress) || !IP_LITERAL.test(info.remoteAddress)) return 'unverifiable';
  const script = [
    "$ErrorActionPreference='Stop'",
    `$c=@(Get-NetTCPConnection -State Established -LocalAddress '${powershellQuote(info.localAddress)}' -LocalPort ${info.localPort} -RemoteAddress '${powershellQuote(info.remoteAddress)}' -RemotePort ${info.remotePort} -ErrorAction Stop)`,
    "if($c.Count -ne 1){'AMBIGUOUS';exit 0}",
    '$owner=[int]$c[0].OwningProcess',
    '$p=$owner',
    'for($i=0;$i -lt 32 -and $p -gt 0;$i++){',
    `  if($p -eq ${childPid}){'OWNED';exit 0}`,
    '  $proc=Get-CimInstance Win32_Process -Filter "ProcessId=$p" -ErrorAction SilentlyContinue',
    '  if(-not $proc){break}',
    '  $p=[int]$proc.ParentProcessId',
    '}',
    "'UNOWNED'",
  ].join(';');
  try {
    const output = (await run(script)).trim();
    if (output === 'OWNED') return 'owned';
    if (output === 'UNOWNED') return 'unowned';
    return 'unverifiable';
  } catch {
    return 'unverifiable';
  }
}

function procAddress(address: string, port: number): string | null {
  const ipv4 = address.replace(/^::ffff:/i, '').split('.');
  if (ipv4.length !== 4 || ipv4.some((part) => !/^\d+$/.test(part) || Number(part) > 255)) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const bytes = ipv4.map((part) => Number(part).toString(16).padStart(2, '0')).reverse().join('').toUpperCase();
  return `${bytes}:${port.toString(16).padStart(4, '0').toUpperCase()}`;
}

export async function linuxOwnershipCheck(
  info: PortTuple,
  childPid: number,
  readProc: (relPath: string) => string = (relPath) => readFileSync(`/proc/${relPath}`, 'utf8'),
): Promise<ConnectionOwnership> {
  const local = procAddress(info.localAddress, info.localPort);
  const remote = procAddress(info.remoteAddress, info.remotePort);
  if (!local || !remote || !Number.isSafeInteger(childPid) || childPid <= 0) return 'unverifiable';
  try {
    const matches = ['net/tcp', 'net/tcp6'].flatMap((file) => {
      let table: string;
      try {
        table = readProc(file);
      } catch (error) {
        if (file === 'net/tcp6' && (error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
      return table.split('\n').slice(1).flatMap((line) => {
        const fields = line.trim().split(/\s+/);
        const addresses = file.endsWith('tcp6') ? [`0000000000000000FFFF0000${local}`, `0000000000000000FFFF0000${remote}`] : [local, remote];
        return fields[1] === addresses[0] && fields[2] === addresses[1] && fields[3] === '01' ? [fields[9]] : [];
      });
    });
    if (matches.length !== 1 || !/^\d+$/.test(matches[0])) return 'unverifiable';
    const inode = `socket:[${matches[0]}]`;
    const pids = readdirSync('/proc').filter((name) => /^\d+$/.test(name));
    let found = false;
    for (const pid of pids) {
      let descriptors: string[];
      try { descriptors = readdirSync(`/proc/${pid}/fd`); } catch { continue; }
      for (const fd of descriptors) {
        let link: string;
        try { link = readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { continue; }
        if (link !== inode) continue;
        found = true;
        let current = Number(pid);
        for (let depth = 0; depth < 32 && current > 0; depth++) {
          if (current === childPid) return 'owned';
          const stat = readProc(`${current}/stat`);
          const parent = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1];
          current = Number(parent);
          if (!Number.isSafeInteger(current)) return 'unverifiable';
        }
      }
    }
    return found ? 'unowned' : 'unverifiable';
  } catch {
    return 'unverifiable';
  }
}

export async function macOwnershipCheck(
  info: PortTuple,
  childPid: number,
  runLsof: (argv: string[]) => string = (argv) => execFileSync('lsof', argv, { encoding: 'utf8', timeout: 8_000 }),
  runPs: (pid: number) => string = (pid) => execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', timeout: 8_000 }),
): Promise<ConnectionOwnership> {
  if (!IP_LITERAL.test(info.localAddress) || !IP_LITERAL.test(info.remoteAddress) ||
    !Number.isSafeInteger(childPid) || childPid <= 0 ||
    !Number.isInteger(info.localPort) || info.localPort < 1 || info.localPort > 65535 ||
    !Number.isInteger(info.remotePort) || info.remotePort < 1 || info.remotePort > 65535) return 'unverifiable';
  try {
    const output = runLsof(['-nP', `-iTCP@${info.localAddress}:${info.localPort}`, '-sTCP:ESTABLISHED', '-F', 'pn']);
    const endpoint = `${info.localAddress}:${info.localPort}->${info.remoteAddress}:${info.remotePort}`;
    const owners: number[] = [];
    let pid = 0;
    for (const line of output.split('\n')) {
      if (/^p\d+$/.test(line)) pid = Number(line.slice(1));
      if (line === `n${endpoint}` && pid > 0) owners.push(pid);
    }
    if (owners.length !== 1) return 'unverifiable';
    pid = owners[0];
    for (let depth = 0; depth < 32 && pid > 0; depth++) {
      if (pid === childPid) return 'owned';
      const parent = runPs(pid).trim();
      if (!/^\d+$/.test(parent)) return 'unverifiable';
      pid = Number(parent);
    }
    return 'unowned';
  } catch {
    return 'unverifiable';
  }
}

async function defaultOwnershipCheck(info: PortTuple, childPid: number): Promise<ConnectionOwnership> {
  if (process.platform === 'linux') {
    // The TCP handshake can finish before the server accepts the socket into its fd table.
    for (let attempt = 0; attempt < 20; attempt++) {
      const result = await linuxOwnershipCheck(info, childPid);
      if (result !== 'unverifiable') return result;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return 'unverifiable';
  }
  if (process.platform === 'darwin') return macOwnershipCheck(info, childPid);
  if (process.platform === 'win32') return windowsOwnershipCheck(info, childPid);
  return 'unverifiable';
}

function checkPortAvailable(port: number): Promise<NodeJS.ErrnoException | null> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', resolve);
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(null)));
  });
}

function copyResponseHeaders(response: IncomingMessage): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(response.headers)) {
    if (value === undefined) continue;
    if (['connection', 'keep-alive', 'transfer-encoding'].includes(key.toLowerCase())) continue;
    headers[key] = value;
  }
  return headers;
}


export async function startSessionGateway(options: SessionGatewayOptions): Promise<SessionGatewayResult> {
  // TCP loopback on a random port: own endpoint for inference, and Headroom's dashboard settings
  // still see a loopback peer when the bridge on the shared port forwards to it.
  const transport = options.transport ?? 'tcp';
  let dir = '';
  let socketPath = '';
  let port = 0;
  try {
    if (transport === 'uds') {
      dir = mkdtempSync(shortSocketDir(), { encoding: 'utf8' });
      socketPath = path.join(dir, 'headroom.sock');
      if (statSync(dir).mode & 0o077) throw new Error(`the socket directory ${dir} is not private`);
    } else if (options.port !== undefined) {
      port = options.port;
    } else {
      for (let attempt = 0; attempt < 5 && !port; attempt++) {
        const candidate = 40_000 + Math.floor(Math.random() * 20_000);
        if (!(await checkPortAvailable(candidate))) port = candidate;
      }
      if (!port) return { ok: false, detail: 'no free loopback port for the Headroom child' };
    }
  } catch (e) {
    return { ok: false, detail: (e as Error).message };
  }
  if (transport === 'tcp' && options.port !== undefined) {
    try {
      const error = await checkPortAvailable(port);
      if (error?.code === 'EADDRINUSE') {
        return { ok: false, detail: `the Headroom gateway port ${port} is already in use; stop the other proxy or set TERSIO_HEADROOM_PROXY_URL` };
      }
      if (error) return { ok: false, detail: `the Headroom gateway port ${port} is unavailable: ${error.message}` };
    } catch (error) {
      return { ok: false, detail: `the Headroom gateway port ${port} is unavailable: ${(error as Error).message}` };
    }
  }

  const target = transport === 'uds' ? socketPath : String(port);
  let child: ChildProcess;
  try {
    child = spawn(options.bin, [...(options.argsPrefix ?? []), ...childArgv(transport, target)], {
      env: childEnv(),
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
  } catch (e) {
    if (dir) rmSync(dir, { recursive: true, force: true });
    return { ok: false, detail: `the dedicated Headroom child could not start: ${(e as Error).message}` };
  }
  const killChild = (): void => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    try { child.kill('SIGTERM'); } catch { /* already exited */ }
  };
  // OMP aborts a session_shutdown handler at 2000 ms, so the exit hook must not rely on SIGTERM surviving that long.
  const killChildOnExit = (): void => {
    unregisterSessionGatewayChild(child.pid ?? 0);
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    try { child.kill('SIGKILL'); } catch { /* already exited */ }
  };
  process.once('exit', killChildOnExit);
  child.once('exit', () => {
    process.removeListener('exit', killChildOnExit);
    unregisterSessionGatewayChild(child.pid ?? 0);
  });
  if (child.pid) registerSessionGatewayChild(child.pid);
  let stopping: Promise<void> | undefined;
  function stopChild(): Promise<void> {
    if (stopping) return stopping;
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
      process.removeListener('exit', killChildOnExit);
      return Promise.resolve();
    }
    const { promise, resolve } = withResolvers<void>();
    const onExit = (): void => resolve();
    child.once('exit', onExit);
    killChild();
    // OMP aborts session_shutdown at 2000 ms; SIGKILL and the deadline stay below that.
    const force = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
      }
    }, 500);
    const deadline = setTimeout(resolve, 1_000);
    stopping = promise.finally(() => {
      clearTimeout(force);
      clearTimeout(deadline);
      child.removeListener('exit', onExit);
      process.removeListener('exit', killChildOnExit);
    });
    return stopping;
  }
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-2_048);
  });
  let exitDetail = '';
  child.on('error', (error) => {
    exitDetail = error.message;
  });
  child.on('exit', (code, signal) => {
    exitDetail = `Headroom child exited (${signal ?? code})`;
  });

  const connectOptions = (pathname: string, method: string): http.RequestOptions =>
    transport === 'uds'
      ? { socketPath, path: pathname, method, agent: false }
      : { host: '127.0.0.1', port, path: pathname, method, agent: false };

  const verify: (info: PortTuple) => Promise<ConnectionOwnership> =
    transport === 'uds'
      ? async () => 'owned'
      : (options.ownershipCheck ?? ((info: PortTuple) => defaultOwnershipCheck(info, child.pid ?? 0)));

  const connectChild = async (): Promise<{ socket: Socket } | { error: string }> => {
    if (child.exitCode !== null || child.signalCode !== null) return { error: 'the Headroom child has exited' };
    const socket = transport === 'uds' ? net.connect(socketPath) : net.connect(port, '127.0.0.1');
    socket.pause();
    const connected = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        socket.destroy();
        resolve(false);
      }, 5_000);
      socket.once('connect', () => {
        clearTimeout(timer);
        resolve(true);
      });
      socket.once('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
    if (!connected) {
      socket.destroy();
      return { error: 'the Headroom child is not accepting connections' };
    }
    if (transport === 'uds') return { socket };
    const ownership = await verify({
      localAddress: socket.remoteAddress ?? '127.0.0.1',
      localPort: socket.remotePort ?? 0,
      remoteAddress: socket.localAddress ?? '127.0.0.1',
      remotePort: socket.localPort ?? 0,
    });
    if (ownership === 'owned') return { socket };
    socket.destroy();
    return {
      error:
        ownership === 'unowned'
          ? 'the listener on the child port is not the Headroom child; refusing to send credentials'
          : `child listener ownership could not be verified; refusing to send credentials${process.platform === 'darwin' ? '; verify that lsof is installed and available' : ''}`,
    };
  };


  const compress: SessionGateway['compress'] = async (payload, model, signal, sessionId) => {
    signal?.throwIfAborted();
    const deadline = AbortSignal.timeout(15_000);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const shapes = (['messages', 'input', 'contents'] as const).filter((key) => key in payload);
    if (shapes.length !== 1) throw new Error('Headroom: unsupported or ambiguous compression request shape');
    const key = shapes[0];
    const wireShape = key === 'input' ? 'openai_responses' : key === 'contents' ? 'gemini' : 'messages';
    const requestModel = typeof payload.model === 'string' ? payload.model : model;
    const body = JSON.stringify({
      ...payload,
      model: requestModel,
      config: sessionId ? { session_id: sessionId } : {},
      gateway: { can_redrive: false, can_relay_response: false },
    });
    const connected = await connectChild();
    if ('error' in connected) throw new Error(`Headroom: ${connected.error}`);
    if (requestSignal.aborted) {
      connected.socket.destroy();
      requestSignal.throwIfAborted();
    }
    const agent = new http.Agent({ keepAlive: false });
    agent.createConnection = () => connected.socket;
    const { promise, resolve, reject } = withResolvers<unknown>();
    const request = http.request({
      ...connectOptions('/v1/compress', 'POST'),
      agent,
      headers: { 'content-type': 'application/json' },
      signal: requestSignal,
    }, (response) => {
      if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
        response.resume();
        reject(new Error(`Headroom: compression returned HTTP ${response.statusCode ?? 502}`));
        return;
      }
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('error', reject);
      response.on('aborted', () => reject(new Error('Headroom: compression response aborted')));
      response.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { reject(new Error('Headroom: compression returned malformed JSON')); }
      });
    });
    request.on('error', reject);
    connected.socket.resume();
    request.end(body);
    const result = await promise;
    requestSignal.throwIfAborted();
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new Error('Headroom: invalid compression response');
    }
    const response = result as Record<string, unknown>;
    if (response.wire_shape !== wireShape || !Array.isArray(response.obligations) || response.obligations.length !== 0 ||
      !response.headers || typeof response.headers !== 'object' || Array.isArray(response.headers) ||
      Object.keys(response.headers).length !== 0 || !response.body || typeof response.body !== 'object' ||
      Array.isArray(response.body) || !(key in response.body) ||
      (response.body as Record<string, unknown>).model !== requestModel) {
      throw new Error('Headroom: unsupported compression response');
    }
    const { config: _config, gateway: _gateway, ...providerBody } = response.body as Record<string, unknown>;
    if (!Array.isArray(providerBody[key]) && !(key === 'input' && typeof providerBody[key] === 'string')) {
      throw new Error('Headroom: invalid compression response body');
    }
    if ('config' in payload) providerBody.config = payload.config;
    if ('gateway' in payload) providerBody.gateway = payload.gateway;
    if ('model' in payload) providerBody.model = payload.model;
    else delete providerBody.model;
    return providerBody;
  };

  const ready = await waitUntilReady(transport === 'uds' ? { socketPath } : { port }, child, options.readyTimeoutMs ?? 20_000);
  if (!ready) {
    const reason = exitDetail || stderr.trim().split('\n')[0] || 'it never answered /readyz';
    await stopChild();
    try {
      if (dir) rmSync(dir, { recursive: true, force: true });
    } catch {
      /* temporary directory cleanup is best effort */
    }
    return { ok: false, detail: `the dedicated Headroom child did not start: ${reason.slice(0, 300)}` };
  }

  // A foreign listener that answered /readyz must not make the start look healthy on Windows.
  if (transport === 'tcp') {
    const probe = await connectChild();
    if ('error' in probe) {
      await stopChild();
      if (dir) rmSync(dir, { recursive: true, force: true });
      return { ok: false, detail: probe.error };
    }
    probe.socket.destroy();
  }

  let dashboard: http.Server | undefined;
  let dashboardClosing: Promise<void> = Promise.resolve();
  const sharedDashboardPort = options.dashboardPort;
  let dashboardPort = options.dashboardPort;
  const openDashboard = async (): Promise<string | undefined> => {
    await dashboardClosing;
    if (dashboard || dashboardPort === undefined) return undefined;
    const handleDashboard = (request: http.IncomingMessage, response: http.ServerResponse): void => {
      response.setHeader('connection', 'close');
      response.setHeader('x-tersio-omp-dashboard', '1');
      let url: URL;
      try {
        url = new URL(request.url ?? '/', 'http://localhost');
      } catch {
        response.writeHead(400).end();
        return;
      }
      // DNS rebinding and cross-site writes: the bridge only serves the local dashboard.
      const hostname = (request.headers.host ?? '').replace(/:\d+$/, '');
      const loopbackHost = hostname === 'localhost' || hostname === '127.0.0.1';
      const origin = request.headers.origin;
      const loopbackOrigin = origin === undefined || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin);
      const read = request.method === 'GET' && (url.pathname === '/dashboard' || url.pathname.startsWith('/dashboard/') ||
        ['/health', '/settings', '/settings/schema', '/stats', '/stats-lifetime', '/stats-history'].includes(url.pathname));
      const write = request.method === 'POST' && loopbackOrigin && ['/settings', '/settings/apply'].includes(url.pathname);
      if (!loopbackHost || !(read || write) || url.pathname.includes('%')) {
        response.writeHead(403).end();
        return;
      }
      void connectChild().then((connected) => {
        if ('error' in connected) {
          response.writeHead(502).end();
          return;
        }
        const agent = new http.Agent({ keepAlive: false });
        agent.createConnection = () => connected.socket;
        const headers: http.OutgoingHttpHeaders = {};
        if (write) {
          for (const name of ['content-type', 'content-length']) {
            const value = request.headers[name];
            if (value !== undefined) headers[name] = value;
          }
        }
        const outgoing = http.request(
          { ...connectOptions(`${url.pathname}${url.search}`, request.method ?? 'GET'), agent, headers },
          (incoming) => {
            response.writeHead(incoming.statusCode ?? 502, copyResponseHeaders(incoming));
            incoming.pipe(response);
          },
        );
        outgoing.on('error', () => {
          if (!response.headersSent) response.writeHead(502);
          response.end();
        });
        connected.socket.resume();
        if (write) request.pipe(outgoing);
        else outgoing.end();
      }).catch(() => response.writeHead(502).end());
    };
    const listen = async (port: number): Promise<NodeJS.ErrnoException | null> => {
      const server = http.createServer(handleDashboard);
      const error = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
        server.once('error', resolve);
        server.listen(port, '127.0.0.1', () => resolve(null));
      });
      if (error) return error;
      dashboard = server;
      server.unref();
      return null;
    };
    if (!await listen(dashboardPort)) return undefined;
    const fallback = options.dashboardYieldPort;
    if (fallback !== undefined && fallback !== dashboardPort && !await listen(fallback)) {
      dashboardPort = fallback;
      return `Headroom dashboard port ${sharedDashboardPort} is in use; the dashboard is on http://127.0.0.1:${fallback}/dashboard/`;
    }
    return `Headroom dashboard port ${dashboardPort} is unavailable; this session uses its private proxy and the dashboard may show another session`;
  };
  const closeDashboard = (): Promise<void> => {
    if (!dashboard) return dashboardClosing;
    const server = dashboard;
    dashboard = undefined;
    server.closeAllConnections();
    dashboardClosing = new Promise((resolve) => server.close(() => resolve()));
    return dashboardClosing;
  };
  const warning = await openDashboard();

  // The durable proxy owns the shared port: step aside when its start claims it.
  let yieldTimer: NodeJS.Timeout | undefined;
  let yielding: Promise<void> | undefined;
  let closing = false;
  const yieldDashboardPort = async (): Promise<void> => {
    const target = options.dashboardYieldPort;
    if (target === undefined || target === dashboardPort || dashboard === undefined) return;
    dashboardPort = target;
    await closeDashboard();
    // A session shut down meanwhile: stay closed instead of reopening a listener for a dead session.
    if (closing) return;
    if (await openDashboard()) {
      // The fallback is taken too; leave the shared port free for the proxy that claimed it.
      options.onDashboardWarning?.(
        `Headroom dashboard stopped: port ${target} is unavailable; the shared proxy now owns ${sharedDashboardPort}`,
      );
      return;
    }
    options.onDashboardMoved?.(`http://127.0.0.1:${target}/dashboard/`);
  };
  if (options.dashboardYieldPort !== undefined && options.dashboardYieldPort !== sharedDashboardPort) {
    yieldTimer = setInterval(() => {
      // Only a bridge on the shared port has anything to hand over.
      if (dashboardPort !== sharedDashboardPort) {
        clearInterval(yieldTimer);
        yieldTimer = undefined;
        return;
      }
      if (!headroomProxyPortClaimed(sharedDashboardPort ?? 0)) return;
      if (yieldTimer) clearInterval(yieldTimer);
      yieldTimer = undefined;
      yielding = yieldDashboardPort().catch(() => { });
    }, 1_000);
    yieldTimer.unref();
  }

  child.unref();
  // The diagnostic pipe must not keep an otherwise finished OMP process alive.
  (child.stderr as (typeof child.stderr & { unref?: () => void }))?.unref?.();

  const gateway: SessionGateway = {
    childPid: child.pid ?? 0,
    compress,
    alive: () => child.exitCode === null && child.signalCode === null,
    openDashboard,
    closeDashboard,
    close: async () => {
      closing = true;
      if (yieldTimer) clearInterval(yieldTimer);
      yieldTimer = undefined;
      await yielding;
      await closeDashboard();
      await stopChild();
      if (dir) {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          /* best effort */
        }
      }
    },
  };
  return { ok: true, detail: `dedicated Headroom child ${gateway.childPid} on ${transport}`, gateway, warning };
}


