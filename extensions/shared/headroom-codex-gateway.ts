// Session-only Codex gateway. A dedicated Headroom child serves one private transport; this process
// owns it, and the OMP provider override points at this gate. No models.yml route, no backups.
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
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';

export interface CodexGateway {
  childPid: number;
  /** Fetch through the owned child, without an externally reachable adapter listener. */
  fetch(input: RequestInfo | URL, init: RequestInit | undefined, upstream?: string, api?: string): Promise<Response>;
  /** False once the child exited; requests already fail closed, and the caller may start a new gate. */
  alive?: () => boolean;
  /** Close the gate and its child. Production leaves it open for the life of the process. */
  close(): Promise<void>;
}

export interface CodexGatewayResult {
  ok: boolean;
  detail: string;
  gateway?: CodexGateway;
}

export type ConnectionOwnership = 'owned' | 'unowned' | 'unverifiable';

export interface PortTuple {
  localAddress: string;
  localPort: number;
  remoteAddress: string;
  remotePort: number;
}

export interface CodexGatewayOptions {
  bin: string;
  /** Test seam; production OMP binds the Headroom port. */
  transport?: 'uds' | 'tcp';
  /** Fixed TCP port; absent keeps the random port. */
  port?: number;
  readyTimeoutMs?: number;
  /** Test seam for the TCP four-tuple check. */
  ownershipCheck?: (info: PortTuple) => Promise<ConnectionOwnership>;
}

const ALLOWED_PATHS = [/^\/v1\/models\/?[^/]*$/, /^\/v1\/codex\/responses(\/.*)?$/];

/** The gate forwards Codex Responses and ChatGPT model discovery, and nothing else. */
export function codexRouteDecision(
  method: string,
  url: string,
  headers: Record<string, string | string[] | undefined>,
): { ok: true; path: string } | { ok: false; reason: string } {
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase().startsWith('x-headroom-')) {
      return { ok: false, reason: `refusing the ${name} header; this gate accepts no upstream override` };
    }
  }
  if (!chatGptAuthMarker(headers)) {
    return { ok: false, reason: 'refusing an OpenAI request without a ChatGPT account marker; it would not stay on ChatGPT' };
  }
  const pathname = url.split('?')[0] ?? '';
  if (method === 'GET' && pathname === '/v1/codex/models') return { ok: true, path: '/v1/models' };
  if (!ALLOWED_PATHS.some((pattern) => pattern.test(pathname))) {
    return { ok: false, reason: `refusing ${method} ${pathname}; only Codex Responses and model discovery reach Headroom` };
  }
  if (method !== 'GET' && method !== 'POST') return { ok: false, reason: `refusing ${method} ${pathname}` };
  return { ok: true, path: pathname };
}

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue;
    return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
  }
  return '';
}

/**
 * A ChatGPT account header, or an unverified JWT claim that makes Headroom choose ChatGPT. The claim
 * is only a routing hint; a forged one sends the request to ChatGPT, which rejects the token, never
 * to another upstream.
 */
export function chatGptAccountId(headers: Record<string, string | string[] | undefined>): string {
  const declared = headerValue(headers, 'chatgpt-account-id').trim();
  if (declared) return declared;
  const authorization = headerValue(headers, 'authorization');
  const match = /^Bearer\s+([^\s.]+)\.([^\s.]+)\./.exec(authorization);
  if (!match) return '';
  try {
    const payload = JSON.parse(Buffer.from(match[2]!, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (typeof payload.chatgpt_account_id === 'string') return payload.chatgpt_account_id;
    const auth = payload['https://api.openai.com/auth'];
    if (!auth || typeof auth !== 'object') return '';
    const id = (auth as Record<string, unknown>).chatgpt_account_id;
    return typeof id === 'string' ? id : '';
  } catch {
    return '';
  }
}

export function chatGptAuthMarker(headers: Record<string, string | string[] | undefined>): boolean {
  return chatGptAccountId(headers) !== '';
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
  const { promise, resolve } = Promise.withResolvers<boolean>();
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
    const matches = ['net/tcp', 'net/tcp6'].flatMap((file) => readProc(file).split('\n').slice(1).flatMap((line) => {
      const fields = line.trim().split(/\s+/);
      const addresses = file.endsWith('tcp6') ? [`0000000000000000FFFF0000${local}`, `0000000000000000FFFF0000${remote}`] : [local, remote];
      return fields[1] === addresses[0] && fields[2] === addresses[1] && fields[3] === '01' ? [fields[9]] : [];
    }));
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


export async function startCodexGateway(options: CodexGatewayOptions): Promise<CodexGatewayResult> {
  const transport = options.transport ?? (options.port !== undefined || process.platform === 'win32' ? 'tcp' : 'uds');
  let dir = '';
  let socketPath = '';
  let port = 0;
  try {
    if (transport === 'uds') {
      dir = mkdtempSync(shortSocketDir(), { encoding: 'utf8' });
      socketPath = path.join(dir, 'headroom.sock');
      if (statSync(dir).mode & 0o077) throw new Error(`the socket directory ${dir} is not private`);
    } else {
      port = options.port ?? 40_000 + Math.floor(Math.random() * 20_000);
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
    child = spawn(options.bin, childArgv(transport, target), {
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
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    try { child.kill('SIGKILL'); } catch { /* already exited */ }
  };
  process.once('exit', killChildOnExit);
  child.once('exit', () => process.removeListener('exit', killChildOnExit));
  let stopping: Promise<void> | undefined;
  function stopChild(): Promise<void> {
    if (stopping) return stopping;
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
      process.removeListener('exit', killChildOnExit);
      return Promise.resolve();
    }
    const { promise, resolve } = Promise.withResolvers<void>();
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

  const ownedFetch = async (input: RequestInfo | URL, init: RequestInit | undefined, upstream?: string, api?: string): Promise<Response> => {
    const request = new Request(input, init);
    if (request.headers.has('upgrade')) throw new Error('Headroom: websocket upgrades are not supported by the session transport');
    const url = new URL(request.url);
    const originalPath = url.pathname;
    if (upstream) {
      const base = new URL(upstream);
      if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password ||
        ['localhost', '127.0.0.1', '[::1]', '::1'].includes(base.hostname) || url.origin !== base.origin) {
        throw new Error('Headroom: refusing an untrusted provider endpoint');
      }
      if (api === 'openrouter' && request.method === 'GET') {
        // Native OpenRouter Responses asks for the generation record after an empty terminal stop.
        const generation = `${base.pathname.replace(/\/$/, '')}/generation`;
        if (url.pathname !== generation || url.searchParams.size !== 1 || !url.searchParams.get('id')) {
          throw new Error('Headroom: unsupported OpenRouter lookup path');
        }
      } else {
        if (request.method !== 'POST') throw new Error('Headroom: unsupported provider request method');
        if (api === 'openai-completions' && originalPath.endsWith('/chat/completions')) url.pathname = '/v1/chat/completions';
        else if (api === 'openrouter' && originalPath.endsWith('/chat/completions')) url.pathname = '/v1/chat/completions';
        else if (api === 'openai-responses' && originalPath.endsWith('/responses')) url.pathname = '/v1/responses';
        else if (api === 'openrouter' && originalPath.endsWith('/responses')) url.pathname = '/v1/responses';
        else if (api === 'anthropic-messages' && originalPath.endsWith('/v1/messages')) url.pathname = '/v1/messages';
        else if (api === 'google-generative-ai' && /\/v1beta\/models\/[^/]+:streamGenerateContent$/.test(originalPath))
          url.pathname = originalPath.slice(originalPath.lastIndexOf('/v1beta/models/'));
        else throw new Error('Headroom: unsupported provider inference path');
      }
    } else {
      const decision = codexRouteDecision(request.method, `${url.pathname}${url.search}`, Object.fromEntries(request.headers));
      if (!decision.ok) throw new Error(`Headroom: ${decision.reason}`);
      url.pathname = decision.path;
    }
    const connected = await connectChild();
    if ('error' in connected) throw new Error(`Headroom: ${connected.error}`);
    const headers: http.OutgoingHttpHeaders = {};
    request.headers.forEach((value, name) => {
      if (!['host', 'connection', 'content-length', 'transfer-encoding'].includes(name) &&
        !name.startsWith('x-headroom-')) headers[name] = value;
    });
    if (upstream) {
      const base = new URL(upstream);
      if (api === 'openai-completions' || api === 'openai-responses' || api === 'openrouter') {
        headers['x-headroom-base-url'] = base.origin;
        if (api !== 'openrouter' || request.method === 'POST') headers['x-headroom-original-path'] = originalPath;
      } else {
        headers['x-headroom-base-url'] = `${base.origin}${originalPath.slice(0, originalPath.length - url.pathname.length)}`;
      }
    } else {
      const account = chatGptAccountId(Object.fromEntries(request.headers));
      if (account) headers['chatgpt-account-id'] = account;
    }
    const agent = new http.Agent({ keepAlive: false });
    agent.createConnection = () => connected.socket;
    const { promise, resolve, reject } = Promise.withResolvers<Response>();
    const outbound = http.request({
      ...connectOptions(`${url.pathname}${url.search}`, request.method),
      agent,
      headers,
      signal: request.signal,
    }, (response) => {
      const resultHeaders = new Headers();
      for (const [name, value] of Object.entries(copyResponseHeaders(response))) {
        if (Array.isArray(value)) for (const item of value) resultHeaders.append(name, String(item));
        else if (value !== undefined) resultHeaders.set(name, String(value));
      }
      const status = response.statusCode ?? 502;
      const body = request.method === 'HEAD' || [204, 205, 304].includes(status)
        ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>;
      resolve(new Response(body, { status, statusText: response.statusMessage, headers: resultHeaders }));
    });
    outbound.on('error', reject);
    connected.socket.resume();
    if (request.body) Readable.fromWeb(request.body as NodeReadableStream).pipe(outbound);
    else outbound.end();
    return promise;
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

  child.unref();
  // The diagnostic pipe must not keep an otherwise finished OMP process alive.
  (child.stderr as (typeof child.stderr & { unref?: () => void }))?.unref?.();

  const gateway: CodexGateway = {
    childPid: child.pid ?? 0,
    fetch: ownedFetch,
    alive: () => child.exitCode === null && child.signalCode === null,
    close: async () => {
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
  return { ok: true, detail: `dedicated Headroom child ${gateway.childPid} on ${transport}`, gateway };
}


export type CodexStream = (model: Record<string, unknown>, context: unknown, options: unknown) => unknown;

