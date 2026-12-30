// A temp HOME keeps spawned CLI writes away from the real agent trees.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';

import { sqliteAvailable } from '../../extensions/shared/sqlite.ts';

/** The store reads SQLite in process, or falls back to the binary; tests skip when neither exists. */
export function hasSqlite(): boolean {
  return sqliteAvailable();
}

/** Bun carries the in-process SQLite the CLI prefers, so a check that spawns it skips without one. */
export function hasBun(): boolean {
  return spawnSync('bun', ['--version'], { stdio: 'ignore' }).status === 0;
}

/** Whether this suite runs on Windows, where the resolver asks for `rtk.exe` and `omp.cmd`. */
export function isWindows(): boolean {
  return process.platform === 'win32';
}

/** A fake `rtk` on PATH, carrying the platform's name and script shape; returns the path the resolver finds. */
export function fakeRtkBin(dir: string, lines: string[] = [], cmdBody?: string): string {
  return fakeExecutable(dir, isWindows() ? 'rtk.exe' : 'rtk', lines.join('\n'), cmdBody ?? 'exit /b 0');
}

/** An executable on PATH under the exact name the resolver asks for, written as a POSIX script or a Windows `<name>.cmd`. */
export function fakeExecutable(dir: string, name: string, posixBody: string, windowsBody: string): string {
  mkdirSync(dir, { recursive: true });
  if (process.platform !== 'win32') {
    const file = path.join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${posixBody}\n`, 'utf8');
    chmodSync(file, 0o755);
    return file;
  }
  const file = path.join(dir, `${name}.cmd`);
  writeFileSync(file, `@echo off\r\n${windowsBody.split('\n').join('\r\n')}\r\n`, 'utf8');
  return file;
}

export function cliEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    TERSIO_HOME: path.join(home, '.tersio'),
  };
  // A runner that sets PiG's own root variables would move the host trees out of the fixture home, so the home above is the whole story unless a test sets one of them itself.
  for (const name of [
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'OMP_PROFILE',
    'PI_PROFILE',
    'PI_CONFIG_DIR',
    'PI_CODING_AGENT',
    'PI_CODING_AGENT_DIR',
    'CODEX_HOME',
    'CLAUDE_CONFIG_DIR',
    'DSH_HOME',
    'ANTHROPIC_BASE_URL',
    'TERSIO_TOKENFOLD_BIN',
    'TERSIO_TOKENFOLD_PROXY_URL',
    'PIG_HOME',
    'PIG_CODING_AGENT_DIR',
    'PIG_USE_PI_DIRS',
    'PIG_CODING_AGENT',
    'CODEGRAPH_LIB_PATH',
  ])
    delete env[name];
  return { ...env, ...extra };
}

// TERSIO_HOME is what the settings store resolves through; HOME alone is not enough.
export function withHome<T>(fn: (home: string) => T): T {
  const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-home-'));
  const previous = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    TERSIO_HOME: process.env.TERSIO_HOME,
    OMP_PROFILE: process.env.OMP_PROFILE,
    PI_PROFILE: process.env.PI_PROFILE,
  };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.TERSIO_HOME = path.join(home, '.tersio');
  delete process.env.OMP_PROFILE;
  delete process.env.PI_PROFILE;
  const cleanup = (): void => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    // A spawned child can still hold a copied binary on Windows; the sibling helper retries for the same reason.
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  };
  try {
    const out = fn(home);
    // An async body keeps the fake HOME until it settles.
    if (out instanceof Promise) return out.finally(cleanup) as T;
    cleanup();
    return out;
  } catch (err) {
    cleanup();
    throw err;
  }
}

/** Run a CLI command with captured stdout, stderr, and exit code. */
export async function quietly(
  run: () => Promise<void>,
): Promise<{ out: string[]; err: string[]; code: number | undefined }> {
  const out: string[] = [];
  const err: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.join(' '));
  });
  const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    err.push(args.join(' '));
  });
  const previous = process.exitCode;
  process.exitCode = undefined;
  try {
    await run();
    return { out, err, code: process.exitCode };
  } finally {
    log.mockRestore();
    error.mockRestore();
    process.exitCode = previous;
  }
}

/** A free loopback port from an ephemeral listen. */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
