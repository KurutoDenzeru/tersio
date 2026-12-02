// An install writes every extension dir the package ships; a removal that misses one leaves that extension importing a shared file the same removal deleted, and the agent refuses to start.
import {afterEach, beforeEach, expect, test, vi} from 'vitest';
import {mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

import {PI_TREE_DIRS, runUninstall, SHIPPED_TREE_DIRS} from '../../cli/uninstall.ts';
import type http from 'node:http';
import {handleVendorRoutes} from '../../cli/dashboard-vendor.ts';
import type * as CommonModule from '../../cli/common.ts';
import type * as HostsModule from '../../cli/hosts.ts';
import type * as InteractiveModule from '../../cli/interactive.ts';
import type * as RuntimeModule from '../../extensions/shared/headroom-runtime.ts';
import {withHome} from '../helpers/env.ts';

const controls = vi.hoisted(() => ({
  pids: vi.fn<() => number[] | null>(() => []),
  up: vi.fn(async () => false),
  exec: vi.fn(async () => ({ stdout: '', stderr: '' })),
}));

vi.mock('../../cli/common.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof CommonModule>()),
  dryRun: false,
  yes: false,
  execP: controls.exec,
}));
vi.mock('../../cli/hosts.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof HostsModule>()),
  detectHosts: () => [],
}));
vi.mock('../../cli/interactive.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof InteractiveModule>()),
  tty: () => true,
  askInteractiveChoice: async () => ({ status: 'selected', value: 'headroom' }),
  confirmDestructive: async () => true,
  sayTagged: () => undefined,
  closeRL: () => undefined,
}));
vi.mock('../../extensions/shared/headroom-runtime.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof RuntimeModule>()),
  inspectHeadroomProxyPids: controls.pids,
  headroomRuntimeUp: controls.up,
}));

beforeEach(() => {
  vi.clearAllMocks();
  controls.pids.mockReturnValue([]);
  controls.up.mockResolvedValue(false);
  for (const name of ['OMP_PROFILE', 'PI_PROFILE', 'PI_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'PI_CODING_AGENT',
    'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'PIG_HOME', 'PIG_CODING_AGENT_DIR', 'PIG_USE_PI_DIRS', 'DSH_HOME',
    'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL']) vi.stubEnv(name, undefined);
  vi.stubEnv('TERSIO_HEADROOM_PROXY_URL', 'http://127.0.0.1:8787/');
});
afterEach(() => vi.unstubAllEnvs());

const extensionsDir = fileURLToPath(new URL('../../extensions', import.meta.url));

test('every shipped extension dir has a removal entry, on both hosts', () => {
  const shipped = readdirSync(extensionsDir).filter((name) => statSync(path.join(extensionsDir, name)).isDirectory());
  // ponytail and dsh are not per-host trees: ponytail is its own package, dsh a bundle payload for DeepSeek Harness.
  const trees = shipped.filter((name) => name !== 'ponytail' && name !== 'dsh');
  expect(trees.length).toBeGreaterThan(5);
  for (const tree of trees) {
    expect(SHIPPED_TREE_DIRS as readonly string[], `${tree} would outlive an uninstall`).toContain(tree);
    expect(PI_TREE_DIRS, `${tree} would outlive a pi uninstall`).toContain(tree);
  }
});

test('the pi removal covers the tree root file an install writes', () => {
  // pi discovers <ext>/server.ts beside the extension dirs; removing the dirs but not the file leaves a module whose imports are gone.
  expect(PI_TREE_DIRS).toContain('server.ts');
});

function modelFile(home: string, profile?: string): string {
  const dir = profile
    ? path.join(home, '.omp', 'profiles', profile, 'agent')
    : path.join(home, '.omp', 'agent');
  mkdirSync(dir, { recursive: true });
  return path.join(dir, 'models.yml');
}

function managedRoute(upstream: string): string {
  return `providers:\n  example:\n    api: openai-completions\n    # tersio-headroom-upstream: ${upstream}\n    baseUrl: http://127.0.0.1:8787/v1\n`;
}

test('removing Headroom restores every OMP profile before removing the binary', async () => {
  await withHome(async (home) => {
    const main = modelFile(home);
    const work = modelFile(home, 'work');
    writeFileSync(main, managedRoute('https://default.test/v1'));
    writeFileSync(work, managedRoute('https://work.test/v1'));
    expect(await runUninstall()).toBe(true);
    expect(readFileSync(main, 'utf8')).toContain('baseUrl: https://default.test/v1');
    expect(readFileSync(work, 'utf8')).toContain('baseUrl: https://work.test/v1');
    expect(controls.exec).toHaveBeenCalledOnce();
  });
});

test('removing Headroom refuses a manual route left in another profile', async () => {
  await withHome(async (home) => {
    const main = modelFile(home);
    const work = modelFile(home, 'work');
    const manual = 'providers:\n  example:\n    baseUrl: http://127.0.0.1:8787/v1\n';
    writeFileSync(main, managedRoute('https://default.test/v1'));
    writeFileSync(work, manual);
    expect(await runUninstall()).toBe(false);
    expect(readFileSync(main, 'utf8')).toContain('baseUrl: https://default.test/v1');
    expect(readFileSync(work, 'utf8')).toBe(manual);
    expect(controls.exec).not.toHaveBeenCalled();
  });
});

test.skipIf(process.platform === 'win32')('removing Headroom refuses an unreadable profile route', async () => {
  await withHome(async (home) => {
    const work = modelFile(home, 'work');
    symlinkSync('models.yml', work);
    expect(await runUninstall()).toBe(false);
    expect(controls.exec).not.toHaveBeenCalled();
  });
});

test.each([{ pids: [12345] }, { pids: null }])('removing Headroom leaves an existing or uninspectable proxy alone: $pids', async ({ pids }) => {
  controls.pids.mockReturnValue(pids);
  await withHome(async (home) => {
    const file = modelFile(home);
    const route = managedRoute('https://default.test/v1');
    writeFileSync(file, route);
    expect(await runUninstall()).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(route);
    expect(controls.exec).not.toHaveBeenCalled();
  });
});

test('removing Headroom refuses a proxy that answers without a discoverable process', async () => {
  controls.up.mockResolvedValue(true);
  await withHome(async (home) => {
    const file = modelFile(home);
    const route = managedRoute('https://default.test/v1');
    writeFileSync(file, route);
    expect(await runUninstall()).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(route);
    expect(controls.exec).not.toHaveBeenCalled();
  });
});

test('removing Headroom refuses inactive provider routes in other hosts', async () => {
  await withHome(async (home) => {
    const dir = path.join(home, '.pi', 'agent');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'models.json');
    const models = JSON.stringify({ providers: { inactive: { baseUrl: 'http://localhost:8787/v1' } } });
    writeFileSync(file, models);
    expect(await runUninstall()).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(models);
    expect(controls.exec).not.toHaveBeenCalled();
  });
});

test('removing Headroom refuses a route in an inactive dsh profile', async () => {
  await withHome(async (home) => {
    const dir = path.join(home, '.dsh', 'profiles', 'custom');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'cordis.patch.yml');
    const route = 'baseURL: http://127.0.0.1:8787/v1\n';
    writeFileSync(file, route);
    expect(await runUninstall()).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(route);
    expect(controls.exec).not.toHaveBeenCalled();
  });
});

test('removing Headroom refuses an OpenCode global route under XDG_CONFIG_HOME', async () => {
  await withHome(async (home) => {
    const configHome = path.join(home, 'xdg');
    process.env.XDG_CONFIG_HOME = configHome;
    const dir = path.join(configHome, 'opencode');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'config.json');
    const route = JSON.stringify({ provider: { inactive: { api: 'http://127.0.0.1:8787/v1' } } });
    writeFileSync(file, route);
    expect(await runUninstall()).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(route);
    expect(controls.exec).not.toHaveBeenCalled();
  });
});

test('dashboard removal uses the same proxy safety check', async () => {
  controls.pids.mockReturnValue([12345]);
  await withHome(async () => {
    const responses: Array<{ code: number; body: unknown }> = [];
    const handled = await handleVendorRoutes(
      { url: '/api/vendor/uninstall', method: 'POST' } as http.IncomingMessage,
      {} as http.ServerResponse,
      {
        json: (_res, code, body) => { responses.push({ code, body }); },
        bodyOf: async () => ({ tool: 'headroom' }),
        spawnHeadroomInstall: () => false,
        isVendorTool: (tool): tool is 'headroom' => tool === 'headroom',
      },
    );
    expect(handled).toBe(true);
    expect(responses.at(-1)?.code).toBe(409);
    expect(responses.at(-1)?.body).toMatchObject({ ok: false });
    expect(controls.exec).not.toHaveBeenCalled();
  });
});
