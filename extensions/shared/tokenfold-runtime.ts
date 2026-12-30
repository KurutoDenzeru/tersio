// One tokenfold proxy per machine: started on loopback, health-checked, and recorded so every
// session and the dashboard agree on what is running. The bundle comes from install.ts.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { installTokenfoldBundle, resolveTokenfoldProxyBinary } from '../tokenfold/install.ts';
import type { TokenfoldUpstreams, UpstreamDialect } from './tokenfold-proxy.ts';
import { tokenfoldProxyPort, tokenfoldProxyUrl } from './tokenfold-proxy.ts';
import { tersioHome } from './utils.ts';

export { tokenfoldProxyPort, tokenfoldProxyUrl };

export interface TokenfoldRuntimeResult {
  ok: boolean;
  detail: string;
}

interface ProxyState {
  pid: number;
  port: number;
  upstream: string;
  startedAt: number;
}

function stateFile(): string {
  return path.join(tersioHome(), 'tokenfold', 'proxy.json');
}

function readProxyState(): ProxyState | null {
  try {
    const value: unknown = JSON.parse(readFileSync(stateFile(), 'utf8'));
    if (!value || typeof value !== 'object') return null;
    const state = value as Record<string, unknown>;
    if (typeof state.pid !== 'number' || typeof state.port !== 'number' || typeof state.upstream !== 'string') return null;
    return { pid: state.pid, port: state.port, upstream: state.upstream, startedAt: Number(state.startedAt) || 0 };
  } catch {
    return null;
  }
}

function writeProxyState(state: ProxyState): void {
  const file = stateFile();
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

/** The pid of the running proxy, or null when none answers. */
export function tokenfoldProxyPid(): number | null {
  const state = readProxyState();
  return state && alive(state.pid) ? state.pid : null;
}

/** Whether the proxy answers its health check on the configured port. */
export async function tokenfoldRuntimeUp(): Promise<boolean> {
  const url = tokenfoldProxyUrl().replace(/\/+$/, '');
  try {
    const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) });
    if (!response.ok) return false;
    const body = (await response.json()) as { status?: string };
    return body.status === 'ok';
  } catch {
    return false;
  }
}

/** The upstream the running proxy forwards to, per dialect, or an empty map when it is down. */
export function liveTokenfoldUpstreams(_port?: number, _dialects?: readonly string[]): TokenfoldUpstreams {
  const state = readProxyState();
  if (!state || !alive(state.pid)) return {};
  const dialect: UpstreamDialect = /anthropic/i.test(state.upstream) ? 'anthropic' : 'openai';
  return { [dialect]: state.upstream };
}

/** Remember the upstream a proxy was started with, so a later session reuses it. */
export function saveDeploymentUpstreams(upstreams: TokenfoldUpstreams, _port?: number): void {
  const state = readProxyState();
  const upstream = upstreams.openai ?? upstreams.anthropic;
  if (!state || !upstream) return;
  writeProxyState({ ...state, upstream });
}

function pickUpstream(upstreams: TokenfoldUpstreams): string | null {
  return upstreams.openai ?? upstreams.anthropic ?? null;
}

async function waitForHealth(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await tokenfoldRuntimeUp()) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

/** Stop the proxy this machine started, if any. */
export function stopTokenfoldProxy(): boolean {
  const state = readProxyState();
  if (!state) return false;
  if (alive(state.pid)) {
    try {
      process.kill(state.pid);
    } catch {
      /* already gone */
    }
  }
  rmSync(stateFile(), { force: true });
  return true;
}

/**
 * Make sure a proxy runs and forwards to `upstream`. The bundle installs on first use, the proxy
 * starts detached, and a healthy proxy on another upstream restarts so the route matches.
 */
export async function ensureTokenfoldRuntime(
  first: TokenfoldUpstreams | string,
  second?: TokenfoldUpstreams,
): Promise<TokenfoldRuntimeResult> {
  const upstreams = typeof first === 'string' ? (second ?? {}) : first;
  const wanted = pickUpstream(upstreams);
  if (!wanted) return { ok: false, detail: 'no upstream provider is configured for tokenfold' };
  const state = readProxyState();
  if (await tokenfoldRuntimeUp()) {
    if (state && state.upstream === wanted) return { ok: true, detail: `tokenfold proxy is up at ${tokenfoldProxyUrl()}` };
    stopTokenfoldProxy();
  }
  const proxy = await resolveTokenfoldProxyBinary();
  if (!proxy) {
    try {
      await installTokenfoldBundle();
    } catch (error) {
      return { ok: false, detail: `tokenfold bundle install failed: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  const bin = await resolveTokenfoldProxyBinary();
  if (!bin) return { ok: false, detail: 'tokenfold proxy binary is not installed' };
  const args = ['--upstream', wanted];
  const child = spawn(bin, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  if (typeof child.pid !== 'number') return { ok: false, detail: 'tokenfold proxy did not start' };
  writeProxyState({ pid: child.pid, port: tokenfoldProxyPort(), upstream: wanted, startedAt: Date.now() });
  if (!(await waitForHealth(10_000))) {
    stopTokenfoldProxy();
    return { ok: false, detail: `tokenfold proxy did not answer on ${tokenfoldProxyUrl()}` };
  }
  return { ok: true, detail: `tokenfold proxy started at ${tokenfoldProxyUrl()} -> ${wanted}` };
}

/** True when a tokenfold binary or bundle is present on this machine. */
export function tokenfoldBundlePresent(): boolean {
  return existsSync(path.join(tersioHome(), 'tokenfold', 'bundles'));
}

/** The proxy is a small native binary, so every supported machine fits it. */
export function tokenfoldFitsMachine(): { fits: boolean; detail: string; totalMb: number | null } {
  return { fits: true, detail: 'tokenfold is a native binary with no Python runtime', totalMb: null };
}

/** Pids of running tokenfold proxies, or null when the platform cannot be inspected. */
export function inspectTokenfoldProxyPids(): number[] | null {
  const pid = tokenfoldProxyPid();
  return pid === null ? [] : [pid];
}

/** The session bridge is retired with the Headroom gateway; tokenfold needs no per-session child. */
export async function tersioBridgeOn(_port: number): Promise<boolean> {
  return false;
}

let lock: Promise<unknown> = Promise.resolve();

/** One proxy start at a time: two sessions starting together must not spawn two proxies. */
export async function withTokenfoldRuntimeLock<T>(work: () => Promise<T>): Promise<T | undefined> {
  const previous = lock;
  let release: () => void = () => {};
  lock = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous.catch(() => undefined);
  try {
    return await work();
  } finally {
    release();
  }
}
