import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {afterEach, beforeEach, expect, test, vi} from 'vitest';
import {
    ensureTersioMcp,
    removeTersioMcp,
    tersioMcpConfigured,
    tersioMcpFile,
} from '../../extensions/shared/mcp-config.ts';
import {ompCachedEndpoint, ompModelsDb, restoreOmpGateway, sameUpstream} from '../../extensions/shared/tokenfold-proxy.ts';
import {liveTokenfoldUpstreams} from '../../extensions/shared/tokenfold-runtime.ts';
import {readTokenfoldRoute, setLiveModel} from '../../extensions/shared/tokenfold-routing.ts';
import {installNativeRoute, removeNativeRoute, tokenfoldRouteUpstreams} from '../../extensions/shared/tokenfold-routes.ts';
import {patchState} from '../../extensions/shared/state.ts';
import {ompHostProfile, ompMcpProfile, ompPluginsDir, setOmpHostPaths} from '../../extensions/shared/utils.ts';
import {sqliteAvailable, sqliteExec} from '../../extensions/shared/sqlite.ts';
import {withHome} from '../helpers/env.ts';

beforeEach(() => {
  for (const name of [
    'OMP_PROFILE',
    'PI_PROFILE',
    'PI_CONFIG_DIR',
    'PI_CODING_AGENT_DIR',
    'PI_PROVIDER',
    'PI_MODEL',
    'XDG_DATA_HOME',
  ]) {
    vi.stubEnv(name, undefined);
  }
});

afterEach(() => {
  setOmpHostPaths(null);
  vi.unstubAllEnvs();
});

test('OMP writes MCP to the named profile, leaving the default and agent override unchanged', () => {
  withHome((home) => {
    process.env.OMP_PROFILE = ' work ';
    process.env.PI_PROFILE = 'legacy';
    process.env.PI_CONFIG_DIR = '.custom-omp';
    process.env.PI_CODING_AGENT_DIR = path.join(home, 'other-agent');
    const root = path.join(home, '.custom-omp');
    const defaultFile = path.join(root, 'agent', 'mcp.json');
    const overrideFile = path.join(home, 'other-agent', 'mcp.json');
    const profileFile = path.join(root, 'profiles', 'work', 'agent', 'mcp.json');
    const existing = '{"mcpServers":{"other":{"command":"other"}}}\n';
    for (const file of [defaultFile, overrideFile, profileFile]) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, existing, 'utf8');
    }

    expect(tersioMcpFile('omp')).toBe(profileFile);
    expect(tersioMcpConfigured('omp')).toBe(false);
    expect(ensureTersioMcp('omp')).toBe(true);
    expect(tersioMcpConfigured('omp')).toBe(true);
    const config = JSON.parse(readFileSync(profileFile, 'utf8')) as { mcpServers: Record<string, unknown> };
    expect(config.mcpServers.other).toEqual({ command: 'other' });
    expect(config.mcpServers.tersio).toBeDefined();
    expect(readFileSync(defaultFile, 'utf8')).toBe(existing);
    expect(readFileSync(overrideFile, 'utf8')).toBe(existing);
    expect(removeTersioMcp('omp')).toBe(true);
    expect(tersioMcpConfigured('omp')).toBe(false);
    expect(readFileSync(defaultFile, 'utf8')).toBe(existing);
    expect(readFileSync(overrideFile, 'utf8')).toBe(existing);
  });
});

test('OMP uses the legacy profile when the canonical selector is absent', () => {
  withHome((home) => {
    process.env.PI_PROFILE = 'legacy';
    process.env.PI_CODING_AGENT_DIR = path.join(home, 'other-agent');
    const expected = path.join(home, '.omp', 'profiles', 'legacy', 'agent', 'mcp.json');
    expect(tersioMcpFile('omp')).toBe(expected);
    expect(ensureTersioMcp('omp')).toBe(true);
    expect(existsSync(expected)).toBe(true);
    expect(existsSync(process.env.PI_CODING_AGENT_DIR)).toBe(false);
  });
});

test.each(['', 'default', '  '])('OMP_PROFILE=%j selects default over an inherited legacy profile', (profile) => {
  withHome((home) => {
    process.env.OMP_PROFILE = profile;
    process.env.PI_PROFILE = 'legacy';
    process.env.PI_CONFIG_DIR = '.custom-omp';
    const root = path.join(home, '.custom-omp');
    const legacyFile = path.join(root, 'profiles', 'legacy', 'agent', 'mcp.json');
    const defaultFile = path.join(root, 'agent', 'mcp.json');
    process.env.PI_CODING_AGENT_DIR = path.dirname(legacyFile);
    mkdirSync(path.dirname(legacyFile), { recursive: true });
    writeFileSync(legacyFile, '{"mcpServers":{"other":{}}}', 'utf8');

    expect(ompMcpProfile()).toBe('default');
    expect(tersioMcpFile('omp')).toBe(defaultFile);
    expect(ensureTersioMcp('omp')).toBe(true);
    expect(readFileSync(legacyFile, 'utf8')).toBe('{"mcpServers":{"other":{}}}');
    expect(existsSync(defaultFile)).toBe(true);
  });
});

test('OMP keeps an explicit default-profile agent override, even when PI_PROFILE is default', () => {
  withHome((home) => {
    process.env.PI_PROFILE = 'default';
    process.env.PI_CODING_AGENT_DIR = path.join(home, '.omp', 'profiles', 'default', 'agent');
    const file = path.join(process.env.PI_CODING_AGENT_DIR, 'mcp.json');
    expect(tersioMcpFile('omp')).toBe(file);
    expect(ensureTersioMcp('omp')).toBe(true);
    expect(existsSync(file)).toBe(true);
    expect(existsSync(path.join(home, '.omp', 'agent', 'mcp.json'))).toBe(false);
  });
});

test('OMP resolves a relative default-profile agent override from the working directory', () => {
  withHome(() => {
    process.env.PI_CODING_AGENT_DIR = 'relative-agent';
    expect(tersioMcpFile('omp')).toBe(path.join(path.resolve('relative-agent'), 'mcp.json'));
  });
});

test.each(['../escape', 'a/b', 'Upper', 'trailing.', 'con', 'lpt9.txt', 'a'.repeat(65)])(
  'invalid OMP profile %j never creates a config',
  (profile) => {
    withHome((home) => {
      process.env.OMP_PROFILE = profile;
      expect(tersioMcpFile('omp')).toBeNull();
      expect(ensureTersioMcp('omp')).toBe(false);
      expect(existsSync(path.join(home, '.omp'))).toBe(false);
    });
  },
);

test('an invalid legacy profile also fails closed', () => {
  withHome((home) => {
    process.env.PI_PROFILE = '../escape';
    expect(tersioMcpFile('omp')).toBeNull();
    expect(ensureTersioMcp('omp')).toBe(false);
    expect(existsSync(path.join(home, '.omp'))).toBe(false);
  });
});

test('default OMP preserves an independent override despite a legacy profile selector', () => {
  withHome((home) => {
    process.env.OMP_PROFILE = 'default';
    process.env.PI_PROFILE = 'legacy';
    const agentDir = path.join(home, 'custom agent');
    const legacyFile = path.join(home, '.omp', 'profiles', 'legacy', 'agent', 'mcp.json');
    process.env.PI_CODING_AGENT_DIR = agentDir;
    mkdirSync(path.dirname(legacyFile), { recursive: true });
    writeFileSync(legacyFile, '{"mcpServers":{"other":{}}}', 'utf8');

    expect(tersioMcpFile('omp')).toBe(path.join(agentDir, 'mcp.json'));
    expect(ensureTersioMcp('omp')).toBe(true);
    expect(readFileSync(legacyFile, 'utf8')).toBe('{"mcpServers":{"other":{}}}');
    expect(existsSync(path.join(agentDir, 'mcp.json'))).toBe(true);
  });
});

test('OMP does not trim spaces from the default agent directory', () => {
  withHome(() => {
    process.env.PI_CODING_AGENT_DIR = ' relative-agent ';
    expect(tersioMcpFile('omp')).toBe(path.join(path.resolve(' relative-agent '), 'mcp.json'));
  });
});

test('Tokenfold reads and restores only the selected OMP profile', () => {
  withHome((home) => {
    process.env.OMP_PROFILE = 'work';
    process.env.PI_CONFIG_DIR = '.custom-omp';
    const root = path.join(home, '.custom-omp');
    const defaultDir = path.join(root, 'agent');
    const profileDir = path.join(root, 'profiles', 'work', 'agent');
    const overrideDir = path.join(home, 'other-agent');
    process.env.PI_CODING_AGENT_DIR = overrideDir;
    const models =
      'providers:\n  example:\n    api: openai-completions\n    baseUrl: https://example.test/v1\n    models:\n    - id: demo\n';
    const config = 'modelRoles:\n  default: example/demo\n';
    for (const dir of [defaultDir, profileDir, overrideDir]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'models.yml'), models, 'utf8');
      writeFileSync(path.join(dir, 'config.yml'), config, 'utf8');
    }

    const proxied = models.replace(
      '    baseUrl: https://example.test/v1',
      '    # tersio-tokenfold-upstream: https://example.test/v1\n    baseUrl: http://127.0.0.1:8787/v1',
    );
    writeFileSync(path.join(profileDir, 'models.yml'), proxied, 'utf8');
    const route = readTokenfoldRoute('omp', 'http://127.0.0.1:8787/');
    expect(route.measured).toBe(true);
    expect(route.provider).toBe('example');
    expect(route.routed).toBe(true);
    expect(readFileSync(path.join(defaultDir, 'models.yml'), 'utf8')).toBe(models);
    expect(readFileSync(path.join(overrideDir, 'models.yml'), 'utf8')).toBe(models);
    expect(restoreOmpGateway(8787)).toBe(true);
    expect(readFileSync(path.join(profileDir, 'models.yml'), 'utf8')).toBe(models);
  });
});

test('a host whose config pins no default role routes the model its session reported', () => {
  withHome((home) => {
    const dir = path.join(home, '.omp', 'agent');
    mkdirSync(dir, {recursive: true});
    writeFileSync(
      path.join(dir, 'models.yml'),
      'providers:\n  example:\n    api: openai-completions\n    baseUrl: https://example.test/v1\n    models:\n    - id: demo\n',
      'utf8',
    );
    writeFileSync(path.join(dir, 'config.yml'), 'modelRoles:\n  smol: example/demo\n', 'utf8');
    expect(readTokenfoldRoute('omp').measured, 'no default role, no route').toBe(false);

    setLiveModel('omp', {provider: 'example', id: 'demo'});
    try {
      const route = readTokenfoldRoute('omp', 'http://127.0.0.1:8787/');
      expect(route.measured).toBe(true);
      expect(route.provider).toBe('example');
      expect(route.baseUrl).toBe('https://example.test/v1');
      expect(tokenfoldRouteUpstreams('omp')).toEqual({openai: 'https://example.test/v1'});
    } finally {
      setLiveModel('omp', null);
    }
    expect(readTokenfoldRoute('omp').measured, 'a dropped model leaves the route unknown').toBe(false);
  });
});

test('Pi and PiG route the model their session reported when the config pins no default', () => {
  withHome((home) => {
    for (const [host, dir] of [['pi', '.pi/agent'], ['pig', '.pig/agent']] as const) {
      const root = path.join(home, dir);
      mkdirSync(root, { recursive: true });
      writeFileSync(path.join(root, 'settings.json'), '{}\n', 'utf8');
      writeFileSync(
        path.join(root, 'models.json'),
        JSON.stringify({
          providers: { example: { api: 'openai-completions', baseUrl: 'https://example.test/v1', models: [{ id: 'demo' }] } },
        }),
        'utf8',
      );
      expect(readTokenfoldRoute(host).measured, `${host}: no pinned default, no route`).toBe(false);

      setLiveModel(host, { provider: 'example', id: 'demo' });
      try {
        const route = readTokenfoldRoute(host, 'http://127.0.0.1:8787/');
        expect(route.measured).toBe(true);
        expect(route.provider).toBe('example');
        expect(route.baseUrl).toBe('https://example.test/v1');
        expect(tokenfoldRouteUpstreams(host)).toEqual({ openai: 'https://example.test/v1' });
      } finally {
        setLiveModel(host, null);
      }
      expect(readTokenfoldRoute(host).measured, `${host}: a dropped model leaves the route unknown`).toBe(false);

      vi.stubEnv('PI_PROVIDER', 'example');
      vi.stubEnv('PI_MODEL', 'demo');
      expect(readTokenfoldRoute(host, 'http://127.0.0.1:8787/').measured, `${host}: the session env answers`).toBe(
        true,
      );
      vi.stubEnv('PI_PROVIDER', undefined);
      vi.stubEnv('PI_MODEL', undefined);
    }
  });
});

test('one proxy upstream serves every dialect, compared by origin', () => {
  expect(sameUpstream('http://127.0.0.1:3425/v1', 'http://127.0.0.1:3425')).toBe(true);
  expect(sameUpstream('http://127.0.0.1:3425/v1', 'http://127.0.0.1:9999/v1')).toBe(false);
  withHome((home) => {
    const dir = path.join(home, '.tersio', 'tokenfold');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, 'proxy.json'),
      JSON.stringify({ pid: process.pid, port: 8787, upstream: 'http://127.0.0.1:3425', startedAt: 1 }),
      'utf8',
    );
    expect(liveTokenfoldUpstreams()).toEqual({
      openai: 'http://127.0.0.1:3425',
      anthropic: 'http://127.0.0.1:3425',
    });
  });
});

test('every model entry that names its own endpoint routes beside its provider', () => {
  withHome((home) => {
    const state = path.join(home, '.tersio', 'tokenfold');
    mkdirSync(state, { recursive: true });
    writeFileSync(
      path.join(state, 'proxy.json'),
      JSON.stringify({ pid: process.pid, port: 8787, upstream: 'http://127.0.0.1:3425', startedAt: 1 }),
      'utf8',
    );

    const omp = path.join(home, '.omp', 'agent');
    mkdirSync(omp, { recursive: true });
    writeFileSync(path.join(omp, 'config.yml'), 'modelRoles:\n  default: magpie/openai-model\n', 'utf8');
    const modelsFile = path.join(omp, 'models.yml');
    const models = 'providers:\n  magpie:\n    api: openai-completions\n    baseUrl: http://127.0.0.1:3425/v1\n    models:\n      - api: openai-completions\n        id: openai-model\n      - api: anthropic-messages\n        baseUrl: http://127.0.0.1:3425\n        id: kiro/claude-haiku-4.5\n      - api: anthropic-messages\n        baseUrl: http://127.0.0.1:3425\n        id: kiro/claude-sonnet-4.5\n';
    writeFileSync(modelsFile, models, 'utf8');
    expect(installNativeRoute('omp', 'http://127.0.0.1:8787/').ok).toBe(true);
    const routed = readFileSync(modelsFile, 'utf8');
    expect(routed).toContain('baseUrl: http://127.0.0.1:8787/v1');
    expect(routed.match(/baseUrl: http:\/\/127\.0\.0\.1:8787$/gm)).toHaveLength(2);
    expect(removeNativeRoute('omp').ok).toBe(true);
    expect(readFileSync(modelsFile, 'utf8')).toBe(models);

    const pi = path.join(home, '.pi', 'agent');
    mkdirSync(pi, { recursive: true });
    writeFileSync(path.join(pi, 'settings.json'), JSON.stringify({ defaultProvider: 'magpie' }), 'utf8');
    const piModels = path.join(pi, 'models.json');
    const piText = JSON.stringify(
      {
        providers: {
          magpie: {
            api: 'openai-completions',
            baseUrl: 'http://127.0.0.1:3425/v1',
            models: [
              { id: 'openai-model' },
              { id: 'kiro/claude-haiku-4.5', api: 'anthropic-messages', baseUrl: 'http://127.0.0.1:3425' },
              { id: 'kiro/claude-sonnet-4.5', api: 'anthropic-messages', baseUrl: 'http://127.0.0.1:3425' },
            ],
          },
        },
      },
      null,
      2,
    );
    writeFileSync(piModels, `${piText}\n`, 'utf8');
    expect(installNativeRoute('pi', 'http://127.0.0.1:8787/').ok).toBe(true);
    const piRouted = JSON.parse(readFileSync(piModels, 'utf8')) as {
      providers: { magpie: { baseUrl: string; models: Array<{ baseUrl?: string }> } };
    };
    expect(piRouted.providers.magpie.baseUrl).toBe('http://127.0.0.1:8787/v1');
    expect(piRouted.providers.magpie.models[1]!.baseUrl).toBe('http://127.0.0.1:8787');
    expect(piRouted.providers.magpie.models[2]!.baseUrl).toBe('http://127.0.0.1:8787');
    expect(removeNativeRoute('pi').ok).toBe(true);
    expect(readFileSync(piModels, 'utf8')).toBe(`${piText}\n`);
  });
});

test('OMP restores a model-level endpoint beside its provider block', () => {
  withHome((home) => {
    const dir = path.join(home, '.omp', 'agent');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'models.yml');
    writeFileSync(
      file,
      'providers:\n  magpie:\n    baseUrl: http://127.0.0.1:8787/v1\n    models:\n      - api: anthropic-messages\n        baseUrl: http://127.0.0.1:8787\n        id: kiro/claude-haiku-4.5\n',
      'utf8',
    );
    patchState({
      tokenfoldRoutes: {
        omp: [
          { file, provider: 'magpie', original: 'http://127.0.0.1:3425/v1', written: 'http://127.0.0.1:8787/v1' },
          {
            file,
            provider: 'magpie',
            model: 'kiro/claude-haiku-4.5',
            original: 'http://127.0.0.1:3425',
            written: 'http://127.0.0.1:8787',
          },
        ],
      },
    });
    expect(removeNativeRoute('omp').ok).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(
      'providers:\n  magpie:\n    baseUrl: http://127.0.0.1:3425/v1\n    models:\n      - api: anthropic-messages\n        baseUrl: http://127.0.0.1:3425\n        id: kiro/claude-haiku-4.5\n',
    );
  });
});

test('Tokenfold refuses an invalid OMP profile without creating or changing files', () => {
  withHome((home) => {
    process.env.OMP_PROFILE = '../escape';
    const defaultDir = path.join(home, '.omp', 'agent');
    const defaultFile = path.join(defaultDir, 'models.yml');
    mkdirSync(defaultDir, { recursive: true });
    writeFileSync(defaultFile, 'providers:\n', 'utf8');
    expect(readTokenfoldRoute('omp').measured).toBe(false);
    expect(restoreOmpGateway()).toBe(false);
    expect(readFileSync(defaultFile, 'utf8')).toBe('providers:\n');
    expect(existsSync(path.join(home, 'escape'))).toBe(false);
  });
});

test.skipIf(!sqliteAvailable())('Tokenfold reads the OMP model catalog from the active profile data directory', () => {
  withHome((home) => {
    process.env.OMP_PROFILE = 'work';
    process.env.PI_CONFIG_DIR = '.custom-omp';
    process.env.XDG_DATA_HOME = path.join(home, 'xdg');
    const agentDir = path.join(home, '.custom-omp', 'profiles', 'work', 'agent');
    const xdgRoot = path.join(process.env.XDG_DATA_HOME, 'omp');
    const xdgProfile = path.join(xdgRoot, 'profiles', 'work');
    const seed = (dir: string, host: string): void => {
      mkdirSync(dir, { recursive: true });
      sqliteExec(
        path.join(dir, 'models.db'),
        `create table model_cache (provider_id text, models text);
         insert into model_cache values ('example', '[{"id":"demo","api":"openai-completions","baseUrl":"https://${host}.test/v1"}]');`,
      );
    };
    seed(agentDir, 'profile');
    seed(xdgRoot, 'other');
    expect(ompCachedEndpoint('example/demo')?.baseUrl).toBe('https://profile.test/v1');
    seed(xdgProfile, 'xdg-profile');
    const xdgSupported = process.platform === 'linux' || process.platform === 'darwin';
    expect(ompCachedEndpoint('example/demo')?.baseUrl).toBe(
      xdgSupported ? 'https://xdg-profile.test/v1' : 'https://profile.test/v1',
    );

    delete process.env.OMP_PROFILE;
    const overrideDir = path.join(home, 'custom-agent');
    process.env.PI_CODING_AGENT_DIR = overrideDir;
    seed(overrideDir, 'override');
    expect(ompCachedEndpoint('example/demo')?.baseUrl).toBe('https://override.test/v1');
    delete process.env.PI_CODING_AGENT_DIR;
    seed(path.join(home, '.custom-omp', 'agent'), 'default');
    expect(ompCachedEndpoint('example/demo')?.baseUrl).toBe(
      xdgSupported ? 'https://other.test/v1' : 'https://default.test/v1',
    );
  });
});

test('OMP plugin and MCP use the same named profile and its migrated XDG data root', () => {
  withHome((home) => {
    process.env.OMP_PROFILE = 'work';
    process.env.PI_CONFIG_DIR = '.custom-omp';
    process.env.XDG_DATA_HOME = path.join(home, 'data');
    const root = path.join(home, '.custom-omp', 'profiles', 'work');
    const xdg = path.join(home, 'data', 'omp', 'profiles', 'work');
    expect(ompMcpProfile()).toBe('work');
    expect(ompPluginsDir()).toBe(path.join(root, 'plugins'));
    expect(tersioMcpFile('omp')).toBe(path.join(root, 'agent', 'mcp.json'));
    mkdirSync(xdg, { recursive: true });
    const supportsXdg = process.platform === 'linux' || process.platform === 'darwin';
    expect(ompPluginsDir()).toBe(path.join(supportsXdg ? xdg : root, 'plugins'));
    expect(tersioMcpFile('omp')).toBe(path.join(root, 'agent', 'mcp.json'));
  });
});

test('OMP host paths stay fixed after environment and XDG changes', () => {
  withHome((home) => {
    const agentDir = path.join(home, '.omp', 'agent');
    process.env.XDG_DATA_HOME = path.join(home, 'data');
    expect(ompMcpProfile()).toBe('default');
    setOmpHostPaths(agentDir);
    expect(ompMcpProfile()).toBeNull();
    process.env.OMP_PROFILE = 'work';
    mkdirSync(path.join(home, 'data', 'omp'), { recursive: true });
    expect(tersioMcpFile('omp')).toBe(path.join(agentDir, 'mcp.json'));
    expect(ompModelsDb()).toBe(path.join(agentDir, 'models.db'));
    const hostDb = path.join(home, 'actual-models.db');
    setOmpHostPaths(agentDir, hostDb);
    expect(ompModelsDb()).toBe(hostDb);
    setOmpHostPaths(agentDir, hostDb, null);
    expect(ompHostProfile()).toBeNull();
    expect(ompMcpProfile()).toBe('default');
    setOmpHostPaths(agentDir, hostDb, 'work');
    expect(ompMcpProfile()).toBeNull();
    setOmpHostPaths(agentDir, hostDb, null);
    expect(ompPluginsDir()).toBe(
      path.join(
        process.platform === 'linux' || process.platform === 'darwin'
          ? path.join(home, 'data', 'omp')
          : path.join(home, '.omp'),
        'plugins',
      ),
    );
  });
});

test('OMP MCP profile argument overrides inherited selectors and follows the selected XDG data', () => {
  withHome((home) => {
    const argv = process.argv;
    try {
      process.env.OMP_PROFILE = 'other';
      process.env.PI_PROFILE = 'legacy';
      process.env.XDG_DATA_HOME = path.join(home, 'data');
      const work = path.join(home, '.omp', 'profiles', 'work', 'agent');
      const xdg = path.join(home, 'data', 'omp', 'profiles', 'work');
      process.env.PI_CODING_AGENT_DIR = work;
      mkdirSync(xdg, { recursive: true });
      const supportsXdg = process.platform === 'linux' || process.platform === 'darwin';

      process.argv = [argv[0]!, argv[1]!, 'mcp', '--tersio-omp-profile=work'];
      expect(tersioMcpFile('omp')).toBe(path.join(work, 'mcp.json'));
      expect(ompModelsDb()).toBe(path.join(supportsXdg ? xdg : work, 'models.db'));
      expect(ompPluginsDir()).toBe(path.join(supportsXdg ? xdg : path.dirname(work), 'plugins'));

      process.argv = [argv[0]!, argv[1]!, 'mcp', '--tersio-omp-profile=default'];
      expect(tersioMcpFile('omp')).toBe(path.join(home, '.omp', 'agent', 'mcp.json'));
      const defaultData = supportsXdg ? path.join(home, 'data', 'omp') : path.join(home, '.omp');
      expect(ompPluginsDir()).toBe(path.join(defaultData, 'plugins'));
      expect(ompModelsDb()).toBe(path.join(supportsXdg ? defaultData : path.join(defaultData, 'agent'), 'models.db'));

      process.argv = [argv[0]!, argv[1]!, 'mcp', '--tersio-omp-profile=../escape'];
      expect(tersioMcpFile('omp')).toBeNull();
      expect(ompPluginsDir()).toBeNull();

      process.argv = [argv[0]!, argv[1]!, 'install', '--tersio-omp-profile=work'];
      expect(tersioMcpFile('omp')).toBe(path.join(home, '.omp', 'profiles', 'other', 'agent', 'mcp.json'));
    } finally {
      process.argv = argv;
    }
  });
});
