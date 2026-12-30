// An install writes every extension dir the package ships; a removal that misses one leaves that extension importing a shared file the same removal deleted, and the agent refuses to start.
import {afterEach, beforeEach, expect, test, vi} from 'vitest';
import {existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

import {PI_TREE_DIRS, runUninstall, SHIPPED_TREE_DIRS} from '../../cli/uninstall.ts';
import type http from 'node:http';
import {handleVendorRoutes} from '../../cli/dashboard-vendor.ts';
import type * as CommonModule from '../../cli/common.ts';
import type * as HostsModule from '../../cli/hosts.ts';
import type * as InteractiveModule from '../../cli/interactive.ts';
import type * as RuntimeModule from '../../extensions/shared/tokenfold-runtime.ts';
import type * as RoutesModule from '../../extensions/shared/tokenfold-routes.ts';
import type * as McpModule from '../../extensions/shared/mcp-config.ts';
import {withHome} from '../helpers/env.ts';

const controls = vi.hoisted(() => ({
  pids: vi.fn<() => number[] | null>(() => []),
  up: vi.fn<() => Promise<boolean>>(async () => false),
  exec: vi.fn<() => Promise<{ stdout: string; stderr: string }>>(async () => ({ stdout: '', stderr: '' })),
  hosts: vi.fn<() => HostsModule.HostEntry[]>(() => []),
  log: vi.fn<() => void>(),
  codexRestore: vi.fn<() => Promise<{ ok: boolean; detail: string }>>(async () => ({ ok: true, detail: 'restored' })),
  claudeRestore: vi.fn<() => Promise<{ ok: boolean; detail: string }>>(async () => ({ ok: true, detail: 'restored' })),
  confirm: vi.fn<() => Promise<boolean>>(async () => true),
  failMcp: false,
}));

vi.mock('../../cli/common.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof CommonModule>()),
  dryRun: false,
  yes: false,
  execP: controls.exec,
}));
vi.mock('../../cli/hosts.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof HostsModule>()),
  detectHosts: controls.hosts,
}));
vi.mock('../../cli/interactive.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof InteractiveModule>()),
  tty: () => true,
  askInteractiveChoice: async () => ({ status: 'selected', value: 'tokenfold' }),
  confirmDestructive: controls.confirm,
  sayTagged: controls.log,
  closeRL: () => undefined,
}));
vi.mock('../../extensions/shared/tokenfold-runtime.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof RuntimeModule>()),
  inspectTokenfoldProxyPids: controls.pids,
  tokenfoldRuntimeUp: controls.up,
}));
vi.mock('../../extensions/shared/tokenfold-routes.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof RoutesModule>()),
  unwrapCodexTokenfold: controls.codexRestore,
  unwrapClaudeTokenfold: controls.claudeRestore,
}));
vi.mock('../../extensions/shared/mcp-config.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof McpModule>();
  return {
    ...actual,
    removeTersioMcp: (host: string) => (controls.failMcp ? false : actual.removeTersioMcp(host)),
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  controls.pids.mockReturnValue([]);
  controls.up.mockResolvedValue(false);
  controls.hosts.mockReturnValue([]);
  controls.failMcp = false;
  for (const name of [
    'OMP_PROFILE',
    'PI_PROFILE',
    'PI_CONFIG_DIR',
    'PI_CODING_AGENT_DIR',
    'PI_CODING_AGENT',
    'XDG_DATA_HOME',
    'XDG_CONFIG_HOME',
    'PIG_HOME',
    'PIG_CODING_AGENT_DIR',
    'PIG_USE_PI_DIRS',
    'DSH_HOME',
    'CODEX_HOME',
    'CLAUDE_CONFIG_DIR',
    'ANTHROPIC_BASE_URL',
  ])
    vi.stubEnv(name, undefined);
  vi.stubEnv('TERSIO_TOKENFOLD_PROXY_URL', 'http://127.0.0.1:8787/');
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
  const dir = profile ? path.join(home, '.omp', 'profiles', profile, 'agent') : path.join(home, '.omp', 'agent');
  mkdirSync(dir, { recursive: true });
  return path.join(dir, 'models.yml');
}

function managedRoute(upstream: string): string {
  return `providers:\n  example:\n    api: openai-completions\n    # tersio-tokenfold-upstream: ${upstream}\n    baseUrl: http://127.0.0.1:8787/v1\n`;
}

test('removing Tokenfold restores every OMP profile before removing the binary', async () => {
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

test('removing Tokenfold refuses a manual route left in another profile', async () => {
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

test.skipIf(process.platform === 'win32')('removing Tokenfold refuses an unreadable profile route', async () => {
  await withHome(async (home) => {
    const work = modelFile(home, 'work');
    symlinkSync('models.yml', work);
    expect(await runUninstall()).toBe(false);
    expect(controls.exec).not.toHaveBeenCalled();
  });
});

test.each([{ pids: [12345] }, { pids: null }])(
  'removing Tokenfold leaves an existing or uninspectable proxy alone: $pids',
  async ({ pids }) => {
    controls.pids.mockReturnValue(pids);
    await withHome(async (home) => {
      const file = modelFile(home);
      const route = managedRoute('https://default.test/v1');
      writeFileSync(file, route);
      expect(await runUninstall()).toBe(false);
      expect(readFileSync(file, 'utf8')).toBe(route);
      expect(controls.exec).not.toHaveBeenCalled();
    });
  },
);

test('removing Tokenfold refuses a proxy that answers without a discoverable process', async () => {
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

test('removing Tokenfold refuses inactive provider routes in other hosts', async () => {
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

test('removing Tokenfold refuses a route in an inactive dsh profile', async () => {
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

test('removing Tokenfold refuses an OpenCode global route under XDG_CONFIG_HOME', async () => {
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

test.each(['codex', 'claude'] as const)('Tokenfold removal reports a thrown %s restore error', async (host) => {
  await withHome(async (home) => {
    const dir = path.join(home, host === 'codex' ? '.codex' : '.claude');
    const file = path.join(dir, host === 'codex' ? 'config.toml' : 'settings.json');
    const route =
      host === 'codex'
        ? 'openai_base_url = "http://127.0.0.1:8787/v1"\n'
        : JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8787' } });
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, route);
    const restore = host === 'codex' ? controls.codexRestore : controls.claudeRestore;
    restore.mockRejectedValueOnce(new Error('read-only config'));
    expect(await runUninstall()).toBe(false);
    expect(controls.log).toHaveBeenCalledWith(
      expect.stringContaining(`Tokenfold ${host} route could not be restored: read-only config`),
    );
    expect(readFileSync(file, 'utf8')).toBe(route);
    expect(controls.exec).not.toHaveBeenCalled();
  });
});

test('OpenCode uninstall honors XDG and refuses a failed MCP removal without deleting the plugin', async () => {
  await withHome(async (home) => {
    const configHome = path.join(home, 'xdg');
    vi.stubEnv('XDG_CONFIG_HOME', configHome);
    const dir = path.join(configHome, 'opencode');
    const plugin = path.join(dir, 'plugins', 'tersio');
    const file = path.join(dir, 'opencode.json');
    const other = { type: 'local', command: ['other'] };
    const config = JSON.stringify({ mcp: { tersio: { type: 'local', command: ['tersio', 'mcp'] }, other } });
    mkdirSync(plugin, { recursive: true });
    writeFileSync(file, config);
    controls.hosts.mockReturnValue([
      {
        id: 'opencode',
        label: 'OpenCode',
        bin: 'opencode',
        installCmd: 'install',
        removeCmd: 'remove',
        installed: true,
        declared: null,
        via: 'tree',
        version: null,
        dir: plugin,
      },
    ]);
    controls.failMcp = true;
    expect(await runUninstall({ host: 'opencode', yes: true })).toBe(false);
    expect(controls.log).toHaveBeenCalledWith(expect.stringContaining('OpenCode MCP entry could not be removed'));
    expect(existsSync(plugin)).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(config);
    controls.failMcp = false;
    expect(await runUninstall({ host: 'opencode', yes: true })).toBe(true);
    expect(existsSync(plugin)).toBe(false);
    expect(JSON.parse(readFileSync(file, 'utf8')).mcp).toEqual({ other });
  });
});

const installedHost = (id: 'claude' | 'pi', home: string): HostsModule.HostEntry => ({
  id,
  label: id,
  bin: id,
  installCmd: 'install',
  removeCmd: 'remove',
  installed: true,
  declared: null,
  via: 'tree',
  version: null,
  dir: path.join(home, id),
});

/** Claude counts as installed for the removal branch only when its marketplace is on disk or detected. */
function seedSettings(home: string, value: string): string {
  const file = path.join(home, '.tersio', 'settings.json');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, value);
  return file;
}

test("uninstalling one agent keeps the others' settings", async () => {
  await withHome(async (home) => {
    const settings = {
      cavemanDefault: 'lite',
      prices: { m: 1 },
      hosts: { claude: { rtkDefault: false }, pi: { rtkDefault: true } },
    };
    const file = seedSettings(home, JSON.stringify(settings));
    controls.hosts.mockReturnValue([installedHost('claude', home), installedHost('pi', home)]);
    expect(await runUninstall({ host: 'claude', yes: true })).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ ...settings, hosts: { pi: { rtkDefault: true } } });

    controls.hosts.mockReturnValue([installedHost('claude', home)]);
    expect(await runUninstall({ host: 'claude', yes: true })).toBe(true);
    expect(existsSync(file)).toBe(false);
  });
});

test('a malformed settings file survives while another agent remains', async () => {
  await withHome(async (home) => {
    const file = seedSettings(home, '{');
    controls.hosts.mockReturnValue([installedHost('claude', home), installedHost('pi', home)]);
    expect(await runUninstall({ host: 'claude', yes: true })).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('{');
    expect(controls.log).toHaveBeenCalledWith(expect.stringContaining('left unchanged'));
  });
});

test('declining an uninstall leaves the Tokenfold route', async () => {
  await withHome(async (home) => {
    controls.hosts.mockReturnValue([installedHost('claude', home)]);
    controls.confirm.mockResolvedValueOnce(false);
    expect(await runUninstall({ host: 'claude' })).toBe(false);
    expect(controls.claudeRestore).not.toHaveBeenCalled();
    expect(await runUninstall({ host: 'claude' })).toBe(true);
    expect(controls.claudeRestore).toHaveBeenCalledOnce();
  });
});

test('OpenCode uninstall does not report an absent MCP entry as a failure', async () => {
  await withHome(async (home) => {
    const configHome = path.join(home, 'xdg');
    vi.stubEnv('XDG_CONFIG_HOME', configHome);
    const plugin = path.join(configHome, 'opencode', 'plugins', 'tersio');
    mkdirSync(plugin, { recursive: true });
    controls.hosts.mockReturnValue([
      {
        id: 'opencode',
        label: 'OpenCode',
        bin: 'opencode',
        installCmd: 'install',
        removeCmd: 'remove',
        installed: true,
        declared: null,
        via: 'tree',
        version: null,
        dir: plugin,
      },
    ]);
    controls.failMcp = true;
    expect(await runUninstall({ host: 'opencode', yes: true })).toBe(true);
    expect(existsSync(plugin)).toBe(false);
    expect(controls.log).not.toHaveBeenCalledWith(expect.stringContaining('OpenCode MCP entry could not be removed'));
  });
});

test.each(['proxy', 'command'] as const)(
  'dashboard removal reports a generic reason on %s failure',
  async (failure) => {
    if (failure === 'proxy') controls.pids.mockReturnValue([12345]);
    else controls.exec.mockRejectedValueOnce(new Error('uninstall command failed'));
    await withHome(async () => {
      const responses: Array<{ code: number; body: unknown }> = [];
      const handled = await handleVendorRoutes(
        { url: '/api/vendor/uninstall', method: 'POST' } as http.IncomingMessage,
        {} as http.ServerResponse,
        {
          json: (_res, code, body) => {
            responses.push({ code, body });
          },
          bodyOf: async () => ({ tool: 'tokenfold' }),
          spawnTokenfoldInstall: () => false,
          isVendorTool: (tool): tool is 'tokenfold' => tool === 'tokenfold',
        },
      );
      expect(handled).toBe(true);
      expect(responses.at(-1)?.code).toBe(409);
      expect(responses.at(-1)?.body).toMatchObject({
        ok: false,
        error: 'Tokenfold was not removed; check the server log for the reason',
      });
      if (failure === 'proxy') expect(controls.exec).not.toHaveBeenCalled();
      else expect(controls.exec).toHaveBeenCalledOnce();
    });
  },
);

test.each(['{,}', '{"mcp": null}', '{"mcp": {'])(
  'OpenCode uninstall preserves the plugin and all MCP files when a config is invalid: %j',
  async (invalid) => {
    await withHome(async (home) => {
      const configHome = path.join(home, 'xdg');
      vi.stubEnv('XDG_CONFIG_HOME', configHome);
      const dir = path.join(configHome, 'opencode');
      const plugin = path.join(dir, 'plugins', 'tersio');
      const json = path.join(dir, 'opencode.json');
      const jsonc = path.join(dir, 'opencode.jsonc');
      const valid = '{"mcp":{"tersio":{"type":"local","command":["tersio","mcp"]},"other":{}}}';
      mkdirSync(plugin, { recursive: true });
      writeFileSync(json, valid);
      writeFileSync(jsonc, invalid);
      controls.hosts.mockReturnValue([
        {
          id: 'opencode',
          label: 'OpenCode',
          bin: 'opencode',
          installCmd: 'install',
          removeCmd: 'remove',
          installed: true,
          declared: null,
          via: 'tree',
          version: null,
          dir: plugin,
        },
      ]);
      expect(await runUninstall({ host: 'opencode', yes: true })).toBe(false);
      expect(existsSync(plugin)).toBe(true);
      expect(readFileSync(json, 'utf8')).toBe(valid);
      expect(readFileSync(jsonc, 'utf8')).toBe(invalid);
      expect(controls.log).toHaveBeenCalledWith(expect.stringContaining('OpenCode MCP entry could not be removed'));
    });
  },
);

test.each(['', ' \n\t'])('OpenCode uninstall skips an empty config file: %j', async (empty) => {
  await withHome(async (home) => {
    const configHome = path.join(home, 'xdg');
    vi.stubEnv('XDG_CONFIG_HOME', configHome);
    const dir = path.join(configHome, 'opencode');
    const plugin = path.join(dir, 'plugins', 'tersio');
    const json = path.join(dir, 'opencode.json');
    const jsonc = path.join(dir, 'opencode.jsonc');
    mkdirSync(plugin, { recursive: true });
    writeFileSync(json, '{"mcp":{"tersio":{"type":"local","command":["tersio","mcp"]},"other":{}}}');
    writeFileSync(jsonc, empty);
    controls.hosts.mockReturnValue([
      {
        id: 'opencode',
        label: 'OpenCode',
        bin: 'opencode',
        installCmd: 'install',
        removeCmd: 'remove',
        installed: true,
        declared: null,
        via: 'tree',
        version: null,
        dir: plugin,
      },
    ]);
    expect(await runUninstall({ host: 'opencode', yes: true })).toBe(true);
    expect(existsSync(plugin)).toBe(false);
    expect(JSON.parse(readFileSync(json, 'utf8')).mcp).toEqual({ other: {} });
    expect(readFileSync(jsonc, 'utf8')).toBe(empty);
  });
});

test('OpenCode uninstall removes JSONC registrations while preserving other entries and comments', async () => {
  await withHome(async (home) => {
    const configHome = path.join(home, 'xdg');
    vi.stubEnv('XDG_CONFIG_HOME', configHome);
    const dir = path.join(configHome, 'opencode');
    const plugin = path.join(dir, 'plugins', 'tersio');
    const file = path.join(dir, 'opencode.jsonc');
    mkdirSync(plugin, { recursive: true });
    writeFileSync(
      file,
      `{\n  // config comment\n  "plugins": [\n    ${JSON.stringify(plugin)}, // plugin comment\n    {"name":"other","options":{"nested":[1,2]}},\n    "other",\n  ],\n}\n`,
    );
    controls.hosts.mockReturnValue([
      {
        id: 'opencode',
        label: 'OpenCode',
        bin: 'opencode',
        installCmd: 'install',
        removeCmd: 'remove',
        installed: true,
        declared: null,
        via: 'tree',
        version: null,
        dir: plugin,
      },
    ]);
    expect(await runUninstall({ host: 'opencode', yes: true })).toBe(true);
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('// config comment');
    expect(text).toContain('// plugin comment');
    expect(text).toContain('{"name":"other","options":{"nested":[1,2]}}');
    // The bare string survives on its own line, not merely inside the object entry above.
    expect(text.split('\n').some((line) => /^\s*"other",?\s*$/.test(line))).toBe(true);
    expect(text).not.toContain(JSON.stringify(plugin));
    expect(existsSync(plugin)).toBe(false);
  });
});
