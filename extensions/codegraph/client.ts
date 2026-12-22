import {type ChildProcess, fork} from 'node:child_process';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {resolveHostBinary} from '../shared/utils.ts';
import {CODEGRAPH_WRITE_TOOLS, findRepoRoot, resolveCodeGraphLibrary} from './shared.ts';
import type {HostScope} from '../shared/plugin-settings.ts';
import {readCodegraphDefault, readCodegraphSync} from '../shared/plugin-settings.ts';
import {clearWatcherStatus, readWatcherStatus, writeWatcherStatus} from './status-file.ts';
import {installCodeGraphBundle} from './install.ts';
import type {CodeGraphStats, CodeGraphStatus, ExploreResult} from './types.ts';

type Request =
  | { op: 'ensure' | 'status' | 'sync' | 'index' | 'stop'; root: string }
  | { op: 'explore'; root: string; query: string }
  | { op: 'tool'; root: string; tool: string; isError: boolean; host: HostScope | null };

interface Pending {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

// A worker that stops answering must not hold a turn open for the session.
const REQUEST_TIMEOUT_MS = 120_000;

function requestTimeoutMs(): number {
  const configured = Number(process.env.TERSIO_CODEGRAPH_TIMEOUT_MS ?? '');
  return Number.isFinite(configured) && configured > 0 ? configured : REQUEST_TIMEOUT_MS;
}

interface Worker {
  child: ChildProcess;
  pending: Map<number, Pending>;
}

let worker: Worker | undefined;

/** Sessions using each repository's watcher. A subagent shares the process, so only the last one out stops it. */
const holders = new Map<string, Set<object>>();

interface Bootstrap {
  controller: AbortController;
  roots: Map<string, ((message: string) => void) | undefined>;
  done?: Promise<void>;
}

let bootstrap: Bootstrap | undefined;
const bootstrapStatusRoots = new Set<string>();
const bootstrapRetryAfter = new Map<string, number>();
let bootstrapCleanupRegistered = false;
let nextId = 0;

function publishBootstrapStatus(entry: string, error?: string): void {
  try {
    writeWatcherStatus(entry, { isWatching: false, isIndexing: error === undefined, error });
    bootstrapStatusRoots.add(entry);
  } catch {
    // Status reporting must not prevent installation.
  }
}

function setReferenced(child: ChildProcess, active: boolean): void {
  if (active) {
    child.ref();
    child.channel?.ref?.();
  } else {
    child.channel?.unref?.();
    child.unref();
  }
}

function startWorker(): Worker {
  if (worker?.child.connected) return worker;
  const lib = resolveCodeGraphLibrary();
  if (!lib) throw new Error('CodeGraph bundle is not installed.');
  const bundledNode = path.resolve(path.dirname(lib), '..', '..', process.platform === 'win32' ? 'node.exe' : 'node');
  const node = existsSync(bundledNode)
    ? bundledNode
    : resolveHostBinary(process.platform === 'win32' ? 'node.exe' : 'node');
  if (!node) throw new Error('CodeGraph requires Node.js 22.5 or later.');
  const sourceEntry = fileURLToPath(new URL('./worker.ts', import.meta.url));
  const entry = existsSync(sourceEntry) ? sourceEntry : fileURLToPath(new URL('./worker.js', import.meta.url));
  // Node refuses to strip types under node_modules, so an installed .ts worker needs bun instead.
  const tsRunner = entry.endsWith('.ts') && entry.includes(`${path.sep}node_modules${path.sep}`);
  const bun = tsRunner ? resolveHostBinary(process.platform === 'win32' ? 'bun.exe' : 'bun') : null;
  const child = fork(entry, [], {
    execPath: bun ?? node,
    execArgv: bun ? [] : ['--liftoff-only'],
    // Tersio's standing choice: CodeGraph's upstream telemetry stays off in everything it spawns,
    // even when the user's own shell exports CODEGRAPH_TELEMETRY=1.
    env: { ...process.env, CODEGRAPH_LIB_PATH: lib, CODEGRAPH_TELEMETRY: '0' },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    windowsHide: true,
  });
  const instance: Worker = { child, pending: new Map() };
  worker = instance;
  child.on('message', (message: unknown) => {
    if (!message || typeof message !== 'object' || !('id' in message) || typeof message.id !== 'number') return;
    const waiting = instance.pending.get(message.id);
    if (!waiting) return;
    instance.pending.delete(message.id);
    if ('error' in message && typeof message.error === 'string') waiting.reject(new Error(message.error));
    else if ('result' in message) waiting.resolve(message.result);
    else waiting.reject(new Error('Invalid response from CodeGraph worker.'));
    if (instance.pending.size === 0) setReferenced(child, false);
  });
  const fail = (error: Error): void => {
    if (worker === instance) worker = undefined;
    for (const waiting of instance.pending.values()) waiting.reject(error);
    instance.pending.clear();
  };
  child.once('error', fail);
  child.once('exit', (code, signal) => {
    fail(new Error(`CodeGraph worker exited (${signal ?? code ?? 'unknown'}).`));
  });
  setReferenced(child, false);
  return instance;
}

function request<T>(payload: Request): Promise<T> {
  let instance: Worker;
  try {
    instance = startWorker();
  } catch (error) {
    return Promise.reject(error);
  }
  const id = ++nextId;
  setReferenced(instance.child, true);
  return new Promise<T>((resolve, reject) => {
    const settle = (): void => {
      if (instance.pending.size === 0) setReferenced(instance.child, false);
    };
    // unref'd: a deadline must not be the reason the host process stays alive.
    const timer = setTimeout(() => {
      const waiting = instance.pending.get(id);
      if (!waiting) return;
      instance.pending.delete(id);
      reject(new Error(`CodeGraph did not answer within ${requestTimeoutMs()}ms.`));
      settle();
    }, requestTimeoutMs());
    timer.unref();
    instance.pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value as T);
      },
      reject: (reason) => {
        clearTimeout(timer);
        reject(reason);
      },
    });
    instance.child.send({ id, ...payload }, (error) => {
      if (!error) return;
      const waiting = instance.pending.get(id);
      instance.pending.delete(id);
      clearTimeout(timer);
      waiting?.reject(error);
      settle();
    });
  });
}

function bootstrapRuntime(root: string, report?: (message: string) => void): Bootstrap {
  if (bootstrap && !bootstrap.controller.signal.aborted) {
    if (!bootstrap.roots.has(root) || report) bootstrap.roots.set(root, report);
    return bootstrap;
  }
  const state: Bootstrap = { controller: new AbortController(), roots: new Map([[root, report]]) };
  bootstrap = state;
  if (!bootstrapCleanupRegistered) {
    bootstrapCleanupRegistered = true;
    process.once('exit', () => {
      for (const entry of bootstrapStatusRoots) clearWatcherStatus(entry);
    });
  }
  const fail = (entry: string, callback: ((message: string) => void) | undefined, error: unknown): void => {
    const message = error instanceof Error ? (error.message.split('\n')[0] ?? error.name) : String(error);
    publishBootstrapStatus(entry, message);
    bootstrapRetryAfter.set(entry, Date.now() + 60_000);
    try {
      callback?.(message);
    } catch {
      // A host notification must not interrupt other repositories.
    }
  };
  publishBootstrapStatus(root);
  const timer = setInterval(() => {
    for (const entry of state.roots.keys()) publishBootstrapStatus(entry);
  }, 5_000);
  timer.unref();
  state.done = (async () => {
    try {
      await installCodeGraphBundle(undefined, state.controller.signal);
      for (const [entry, callback] of state.roots) {
        if (state.controller.signal.aborted) break;
        try {
          if (!(await request<boolean>({ op: 'ensure', root: entry })))
            throw new Error('CodeGraph could not start indexing.');
          clearWatcherStatus(entry);
          bootstrapStatusRoots.delete(entry);
          bootstrapRetryAfter.delete(entry);
        } catch (error) {
          fail(entry, callback, error);
        }
        state.roots.delete(entry);
      }
    } catch (error) {
      if (!state.controller.signal.aborted) {
        for (const [entry, callback] of state.roots) fail(entry, callback, error);
      }
    } finally {
      clearInterval(timer);
      if (bootstrap === state) bootstrap = undefined;
    }
  })();
  return state;
}

/**
 * Await one bundle install, shared with every caller in this process. Resolves at once when the
 * bundle is already present, so the MCP tool and any future caller can make a missing install
 * their own problem instead of a dead end.
 */
export async function ensureCodeGraphBundle(root = process.cwd(), report?: (message: string) => void): Promise<void> {
  const project = findRepoRoot(root);
  if (!project) throw new Error(`CodeGraph needs a git repository at or above ${root}; none found.`);
  if (resolveCodeGraphLibrary()) return;
  if (process.env.PI_OFFLINE === '1') throw new Error('PI_OFFLINE=1, so the CodeGraph bundle could not be fetched.');
  if ((bootstrapRetryAfter.get(project) ?? 0) > Date.now())
    throw new Error('the last CodeGraph install attempt failed; try again in a minute.');
  const state = bootstrapRuntime(project, report);
  await (state.done ?? Promise.resolve());
}

export async function ensureInitializedAndWatching(
  root = process.cwd(),
  report?: (message: string) => void,
  holder?: object,
): Promise<boolean> {
  const project = findRepoRoot(root);
  if (!project) return false;
  if (holder) {
    const held = holders.get(project) ?? new Set<object>();
    held.add(holder);
    holders.set(project, held);
  }
  if (!resolveCodeGraphLibrary()) {
    if (
      process.env.PI_OFFLINE === '1' ||
      process.env.CODEGRAPH_LIB_PATH ||
      (bootstrapRetryAfter.get(project) ?? 0) > Date.now()
    )
      return false;
    bootstrapRuntime(project, report);
    return true;
  }
  return request({ op: 'ensure', root: project });
}

export async function getCodeGraphStatus(root = process.cwd()): Promise<CodeGraphStatus> {
  if (!resolveCodeGraphLibrary()) {
    const observed = readWatcherStatus(findRepoRoot(root) ?? root);
    return {
      initialized: false,
      nodeCount: 0,
      edgeCount: 0,
      fileCount: 0,
      dbSizeBytes: 0,
      isWatching: observed?.isWatching ?? false,
      isIndexing: observed?.isIndexing ?? false,
      watcherObserved: observed !== null,
      error: observed?.error ?? (observed?.isIndexing ? undefined : 'CodeGraph bundle is not installed.'),
    };
  }
  const status = await request<CodeGraphStatus>({ op: 'status', root });
  const observed = readWatcherStatus(findRepoRoot(root) ?? root);
  return {
    ...status,
    watcherObserved: observed !== null,
    isWatching: status.isWatching || observed?.isWatching === true,
    isIndexing: status.isIndexing || observed?.isIndexing === true,
    error: observed?.error ?? status.error,
  };
}

export const syncCodeGraph = (root = process.cwd()): Promise<CodeGraphStats | null> => request({ op: 'sync', root });
export const indexCodeGraph = (root = process.cwd()): Promise<CodeGraphStats> => request({ op: 'index', root });
export const exploreSymbol = (query: string, root = process.cwd()): Promise<ExploreResult> =>
  request({ op: 'explore', root, query });

/** Drops one hold and stops with the last one. Without a holder it stops at once. */
export async function stopWatching(root = process.cwd(), holder?: object): Promise<void> {
  const project = findRepoRoot(root) ?? path.resolve(root);
  if (holder) {
    const held = holders.get(project);
    held?.delete(holder);
    if (held?.size) return;
  }
  holders.delete(project);
  bootstrap?.roots.delete(project);
  clearWatcherStatus(project);
  bootstrapStatusRoots.delete(project);
  if (bootstrap && bootstrap.roots.size === 0) {
    bootstrap.controller.abort();
    await bootstrap.done;
  }
  // A session that started during the wait owns the watcher now.
  if (holders.has(project)) return;
  if (worker?.child.connected) await request({ op: 'stop', root });
}

/** Releases every repository this session held. */
export async function releaseWatching(holder: object): Promise<void> {
  for (const [project, held] of [...holders]) if (held.has(holder)) await stopWatching(project, holder);
}

/** Close the worker process and wait for it to exit, so the bundle's node binary is no longer held open. */
export async function shutdownCodeGraphWorker(): Promise<void> {
  const instance = worker;
  if (!instance) return;
  const { child } = instance;
  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once('exit', () => resolve());
  });
  // The worker exits when its channel closes; the kill is only a backstop for one that is stuck.
  if (child.connected) child.disconnect();
  const backstop = setTimeout(() => child.kill(), 5_000);
  try {
    await exited;
  } finally {
    clearTimeout(backstop);
  }
}

export function onToolFinished(tool: string, isError: boolean, root: string, host?: HostScope | null): void {
  if (isError || readCodegraphDefault(host) !== 'on' || readCodegraphSync() !== 'live') return;
  const name = tool.toLowerCase();
  if (CODEGRAPH_WRITE_TOOLS[name] !== true && name !== 'bash' && name !== 'shell') return;
  const ready = worker?.child.connected ? Promise.resolve(true) : ensureInitializedAndWatching(root);
  void ready
    .then((ok) => (ok ? request({ op: 'tool', root, tool, isError, host: host ?? null }) : undefined))
    .catch(() => undefined);
}
