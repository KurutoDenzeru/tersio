import {chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest';
import type http from 'node:http';
import {handleHeadroomRoutes, type HeadroomRouteCtx} from '../../cli/dashboard-headroom.ts';
import {fakeExecutable, withHome} from '../helpers/env.ts';
import {liveHeadroomUpstreams} from '../../extensions/shared/headroom-runtime.ts';
import {readHeadroomRoute} from '../../extensions/shared/headroom-routing.ts';
import {
    hasNativeRoute,
    headroomRestartConflict,
    headroomRoutedHosts,
    headroomRouteUpstreams,
    routedHeadroomUpstreams,
    inferCodexRootBackup,
    installNativeRoute,
    nativeProxyUrl,
    removeNativeRoute,
    removeTomlSection,
    repairHeadroomRoute,
    restoreCodexRoot,
    routeHostOff,
    routeHostOn,
    setTomlSectionValue,
} from '../../extensions/shared/headroom-routes.ts';
import {readState as storedState} from '../../extensions/shared/state.ts';

vi.mock('../../extensions/shared/headroom-runtime.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../extensions/shared/headroom-runtime.ts')>()),
  liveHeadroomUpstreams: vi.fn<() => ReturnType<typeof liveHeadroomUpstreams>>(() => null),
}));

// One state write can be made to fail after a concurrent process saved another host's route.
const stateHook = vi.hoisted(() => ({ onNextWrite: null as (() => void) | null }));
vi.mock('../../extensions/shared/state.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../extensions/shared/state.ts')>();
  return {
    ...actual,
    patchState: (patch: Parameters<typeof actual.patchState>[0]) => {
      const hook = stateHook.onNextWrite;
      if (!hook) return actual.patchState(patch);
      stateHook.onNextWrite = null;
      hook();
      return false;
    },
  };
});

beforeEach(() => {
  for (const name of ['PIG_HOME', 'PIG_CODING_AGENT_DIR', 'PIG_USE_PI_DIRS']) vi.stubEnv(name, undefined);
});
afterEach(() => vi.unstubAllEnvs());

const PROXY = 'http://127.0.0.1:8787/';

function piLikeHome(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify({
      defaultProvider: 'magpie',
      defaultModel: 'commandcode/deepseek/deepseek-v4.1-flash',
    }),
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'models.json'),
    JSON.stringify(
      {
        providers: { magpie: { api: 'openai-completions', baseUrl: 'http://127.0.0.1:3425/v1' } },
      },
      null,
      2,
    ),
    'utf8',
  );
}

function headroomManifest(home: string, env: Record<string, string>, port = 8787): string {
  const deploy = path.join(home, '.headroom', 'deploy', 'init');
  mkdirSync(deploy, { recursive: true });
  const file = path.join(deploy, 'manifest.json');
  writeFileSync(file, JSON.stringify({ port, updated_at: '2026-01-01T00:00:00Z', base_env: env }), 'utf8');
  return file;
}

function piHome(home: string): void {
  piLikeHome(path.join(home, '.pi', 'agent'));
  headroomManifest(home, { OPENAI_TARGET_API_URL: 'http://127.0.0.1:3425/v1' });
}

function dshHome(home: string): void {
  const root = path.join(home, '.dsh');
  mkdirSync(path.join(root, 'profiles', 'desktop'), { recursive: true });
  writeFileSync(
    path.join(root, 'settings.yaml'),
    `llm-pi-ai:
  providers:
    magpie:
      api: openai-completions
      baseURL: http://127.0.0.1:3425/v1
`,
    'utf8',
  );
  writeFileSync(
    path.join(root, 'profiles', 'desktop', 'cordis.patch.yml'),
    `- id: agent-default-model # magpie
  config:
    provider: magpie
    model: auto/beam-free
- id: llm-pi-ai # magpie
  config:
    providers:
      magpie:
        api: openai-completions
        baseURL: http://127.0.0.1:3425/v1
`,
    'utf8',
  );
}

describe('native headroom routes', () => {
  test('Codex unwrap restores the provider keys Headroom replaced', () => {
    const text = `model = "gpt-6-luna"

# --- Headroom init provider ---
model_provider = "headroom"
openai_base_url = "http://127.0.0.1:8787/v1"

[features]
hooks = true
`;
    expect(
      restoreCodexRoot(text, {
        modelProvider: null,
        modelProviderPresent: false,
        openaiBaseUrl: 'http://127.0.0.1:3425/backend-api/codex',
        openaiBaseUrlPresent: true,
      }),
    ).toBe(`model = "gpt-6-luna"

# --- Headroom init provider ---

openai_base_url = "http://127.0.0.1:3425/backend-api/codex"
[features]
hooks = true
`);
    expect(setTomlSectionValue(text, 'model_providers.magpie', 'base_url', 'http://127.0.0.1:8787/v1')).toContain(
      '[model_providers.magpie]\nbase_url = "http://127.0.0.1:8787/v1"',
    );
  });

  test('Codex never invents a reserved openai provider block', () => {
    const text = `model = "commandcode/deepseek/deepseek-v4.1-flash"
openai_base_url = "http://127.0.0.1:3425/backend-api/codex"

[features]
hooks = true
`;
    // No model_provider means Codex's built-in OpenAI route; `openai_base_url` is the only safe switch.
    expect(inferCodexRootBackup(text)).toMatchObject({
      modelProvider: null,
      modelProviderPresent: false,
      provider: null,
      providerBaseUrl: null,
    });
    expect(inferCodexRootBackup(text.replace('model =', 'model_provider = "openai"\nmodel ='))).toMatchObject({
      provider: null,
    });
    const invalid = `${text}\n[model_providers.openai]\nbase_url = "http://127.0.0.1:8787/v1"\n\n[features]\nhooks = true\n`;
    expect(removeTomlSection(invalid, 'model_providers.openai')).not.toContain('[model_providers.openai]');
  });

  test('routes Pi and puts the endpoint back', () =>
    withHome((home) => {
      piHome(home);
      const routed = installNativeRoute('pi', PROXY);
      expect(routed.ok).toBe(true);
      const modelsFile = path.join(home, '.pi', 'agent', 'models.json');
      expect(JSON.parse(readFileSync(modelsFile, 'utf8')).providers.magpie.baseUrl).toBe('http://127.0.0.1:8787/v1');
      expect(readHeadroomRoute('pi', PROXY).routed).toBe(true);
      expect(hasNativeRoute('pi')).toBe(true);

      const removed = removeNativeRoute('pi');
      expect(removed.ok).toBe(true);
      expect(JSON.parse(readFileSync(modelsFile, 'utf8')).providers.magpie.baseUrl).toBe('http://127.0.0.1:3425/v1');
      expect(hasNativeRoute('pi')).toBe(false);
    }));

  test('refuses to route when the undo record cannot be saved, and leaves the file as it was', () =>
    withHome((home) => {
      piHome(home);
      // A directory where the usage store belongs: every state write fails.
      mkdirSync(path.join(home, '.tersio', 'usage.db'), { recursive: true });
      const modelsFile = path.join(home, '.pi', 'agent', 'models.json');
      const before = readFileSync(modelsFile, 'utf8');
      expect(installNativeRoute('pi', PROXY)).toEqual({
        ok: false,
        detail: 'pi: the route record could not be saved; no endpoint was changed',
      });
      expect(readFileSync(modelsFile, 'utf8')).toBe(before);
      // The refused record must not linger in the process-local copy, where a later route-off would read it as ours.
      expect(hasNativeRoute('pi')).toBe(false);
    }));

  test('a failed route record write leaves another process\'s saved route in place', async () =>
    withHome(async (home) => {
      piHome(home);
      const { patchState, readState } = await vi.importActual<typeof import('../../extensions/shared/state.ts')>(
        '../../extensions/shared/state.ts',
      );
      const other = { file: '/x/config.toml', provider: 'p', original: 'http://o/', written: 'http://127.0.0.1:8787/' };
      // The write fails, and by the time it is rolled back another process has saved codex's route.
      stateHook.onNextWrite = () => {
        patchState({ headroomRoutes: { codex: [other] } });
      };
      expect(installNativeRoute('pi', PROXY).ok).toBe(false);
      expect(readState().headroomRoutes).toEqual({ codex: [other] });
    }));

  // A failed write may have changed the endpoint halfway, so it is rolled back too, and keeps its record when that fails as well.
  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'keeps the record of an endpoint whose write failed and could not be put back',
    () =>
      withHome((home) => {
        piHome(home);
        const modelsFile = path.join(home, '.pi', 'agent', 'models.json');
        chmodSync(modelsFile, 0o444);
        try {
          expect(installNativeRoute('pi', PROXY).ok).toBe(false);
          expect(hasNativeRoute('pi')).toBe(true);
        } finally {
          chmodSync(modelsFile, 0o644);
        }
        expect(removeNativeRoute('pi').ok).toBe(true);
        expect(hasNativeRoute('pi')).toBe(false);
      }),
  );

  test('routes a Pi model that names its own endpoint', () =>
    withHome((home) => {
      piHome(home);
      const modelsFile = path.join(home, '.pi', 'agent', 'models.json');
      const data = JSON.parse(readFileSync(modelsFile, 'utf8'));
      // The model's own endpoint wins over the provider's, so it has to move too.
      data.providers.magpie.models = [
        { id: 'commandcode/deepseek/deepseek-v4.1-flash', baseUrl: 'http://127.0.0.1:3425/v1' },
      ];
      writeFileSync(modelsFile, JSON.stringify(data, null, 2), 'utf8');

      expect(readHeadroomRoute('pi', PROXY).routed).toBe(false);
      expect(installNativeRoute('pi', PROXY).ok).toBe(true);
      const routed = JSON.parse(readFileSync(modelsFile, 'utf8')).providers.magpie;
      expect(routed.baseUrl).toBe('http://127.0.0.1:8787/v1');
      expect(routed.models[0].baseUrl).toBe('http://127.0.0.1:8787/v1');
      expect(readHeadroomRoute('pi', PROXY).routed).toBe(true);

      expect(removeNativeRoute('pi').ok).toBe(true);
      const restored = JSON.parse(readFileSync(modelsFile, 'utf8')).providers.magpie;
      expect(restored.baseUrl).toBe('http://127.0.0.1:3425/v1');
      expect(restored.models[0].baseUrl).toBe('http://127.0.0.1:3425/v1');
    }));

  test('refuses a model endpoint that is a different service', () =>
    withHome((home) => {
      piHome(home);
      const modelsFile = path.join(home, '.pi', 'agent', 'models.json');
      const data = JSON.parse(readFileSync(modelsFile, 'utf8'));
      data.providers.magpie.models = [
        { id: 'commandcode/deepseek/deepseek-v4.1-flash', baseUrl: 'http://10.0.0.9:9999/v1' },
      ];
      writeFileSync(modelsFile, JSON.stringify(data, null, 2), 'utf8');
      const refused = installNativeRoute('pi', PROXY);
      expect(refused.ok).toBe(false);
      expect(refused.detail).toContain('different service');
      expect(JSON.parse(readFileSync(modelsFile, 'utf8')).providers.magpie.baseUrl).toBe('http://127.0.0.1:3425/v1');
    }));

  test('refuses a Pi model-only endpoint when Headroom forwards elsewhere', () =>
    withHome((home) => {
      piHome(home);
      const modelsFile = path.join(home, '.pi', 'agent', 'models.json');
      const data = JSON.parse(readFileSync(modelsFile, 'utf8'));
      delete data.providers.magpie.baseUrl;
      data.providers.magpie.models = [
        { id: 'commandcode/deepseek/deepseek-v4.1-flash', baseUrl: 'http://127.0.0.1:3425/v1' },
      ];
      writeFileSync(modelsFile, JSON.stringify(data, null, 2), 'utf8');
      headroomManifest(home, { OPENAI_TARGET_API_URL: 'http://127.0.0.1:9999/v1' });
      const before = readFileSync(modelsFile, 'utf8');

      const refused = installNativeRoute('pi', PROXY);
      expect(refused.ok).toBe(false);
      expect(refused.detail).toContain('not Headroom');
      expect(readFileSync(modelsFile, 'utf8')).toBe(before);
    }));

  test('routes OpenCode from the live proxy flags when no deployment is saved, and prefers them to a stale one', () =>
    withHome((home) => {
      const file = path.join(home, '.config', 'opencode', 'opencode.json');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(
        file,
        JSON.stringify({
          model: 'anthropic/claude-sonnet-4-5',
          providers: {
            anthropic: {
              package: '@opencode/ai/providers/anthropic',
              settings: { baseURL: 'https://api.anthropic.com' },
            },
          },
        }),
        'utf8',
      );
      // The running proxy names no Anthropic flag, so it forwards to the public API.
      vi.mocked(liveHeadroomUpstreams).mockReturnValue({});
      try {
        // A saved deployment that disagrees must not outweigh the proxy that is actually running.
        headroomManifest(home, { ANTHROPIC_TARGET_API_URL: 'https://stale.example.test' });
        expect(installNativeRoute('opencode', PROXY).ok).toBe(true);
      } finally {
        vi.mocked(liveHeadroomUpstreams).mockReturnValue(null);
      }
    }));

  test('reads and routes OpenCode in XDG_CONFIG_HOME without touching the old config', () =>
    withHome((home) => {
      const previous = process.env.XDG_CONFIG_HOME;
      process.env.XDG_CONFIG_HOME = path.join(home, 'xdg');
      try {
        const file = path.join(home, 'xdg', 'opencode', 'opencode.json');
        const old = path.join(home, '.config', 'opencode', 'opencode.json');
        mkdirSync(path.dirname(file), { recursive: true });
        mkdirSync(path.dirname(old), { recursive: true });
        const legacy = JSON.stringify({
          model: 'legacy/model',
          provider: { legacy: { api: 'https://legacy.example' } },
        });
        writeFileSync(old, legacy);
        writeFileSync(
          file,
          JSON.stringify({
            model: 'anthropic/claude',
            providers: {
              anthropic: { package: '@ai-sdk/anthropic', settings: { baseURL: 'https://api.anthropic.com' } },
            },
          }),
        );
        vi.mocked(liveHeadroomUpstreams).mockReturnValue({});
        expect(installNativeRoute('opencode', PROXY).ok).toBe(true);
        expect(readHeadroomRoute('opencode', PROXY).routed).toBe(true);
        expect(readFileSync(old, 'utf8')).toBe(legacy);
        expect(removeNativeRoute('opencode').ok).toBe(true);
        expect(readFileSync(file, 'utf8')).toContain('https://api.anthropic.com');
        expect(readFileSync(old, 'utf8')).toBe(legacy);
      } finally {
        vi.mocked(liveHeadroomUpstreams).mockReturnValue(null);
        if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = previous;
      }
    }));

  test('routes the effective OpenCode JSONC endpoint when keys are duplicated', () =>
    withHome((home) => {
      const file = path.join(home, '.config', 'opencode', 'opencode.jsonc');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(
        file,
        `{
        "model": "magpie/demo",
        "provider": {
          "magpie": { "options": { "baseURL": "https://ignored.example/v1" } },
          "magpie": { "options": {
            "baseURL": "https://also-ignored.example/v1",
            "baseURL": "http://127.0.0.1:3425/v1"
          } }
        }
      }`,
        'utf8',
      );
      headroomManifest(home, { OPENAI_TARGET_API_URL: 'http://127.0.0.1:3425/v1' });
      expect(installNativeRoute('opencode', PROXY).ok).toBe(true);
      const routed = JSON.parse(readFileSync(file, 'utf8'));
      expect(routed.provider.magpie.options.baseURL).toBe('http://127.0.0.1:8787/v1');
      expect(removeNativeRoute('opencode').ok).toBe(true);
      const restored = JSON.parse(readFileSync(file, 'utf8'));
      expect(restored.provider.magpie.options.baseURL).toBe('http://127.0.0.1:3425/v1');
    }));

  test('validates OpenCode Anthropic package against the Anthropic upstream', () =>
    withHome((home) => {
      const file = path.join(home, '.config', 'opencode', 'opencode.json');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(
        file,
        JSON.stringify({
          model: 'anthropic/claude-sonnet-4-5',
          providers: {
            anthropic: {
              package: '@opencode/ai/providers/anthropic',
              settings: { baseURL: 'https://api.anthropic.com' },
            },
          },
        }),
        'utf8',
      );
      headroomManifest(home, { OPENAI_TARGET_API_URL: 'http://127.0.0.1:3425/v1' });
      const before = readFileSync(file, 'utf8');

      const refused = installNativeRoute('opencode', PROXY);
      expect(refused.ok).toBe(false);
      expect(refused.detail).toContain('--anthropic-api-url');
      expect(readFileSync(file, 'utf8')).toBe(before);
    }));

  test('selects the Headroom deployment matching the configured proxy port', () =>
    withHome((home) => {
      const proxyUrl = 'http://127.0.0.1:9911/';
      const previousUrl = process.env.TERSIO_HEADROOM_PROXY_URL;
      process.env.TERSIO_HEADROOM_PROXY_URL = 'http://127.0.0.1:8787/';
      try {
        piLikeHome(path.join(home, '.pi', 'agent'));
        headroomManifest(home, { OPENAI_TARGET_API_URL: 'http://127.0.0.1:3425/v1' }, 9911);
        const otherProfile = path.join(home, '.headroom', 'deploy', 'other');
        mkdirSync(otherProfile, { recursive: true });
        writeFileSync(
          path.join(otherProfile, 'manifest.json'),
          JSON.stringify({
            port: 8787,
            updated_at: '2027-01-01T00:00:00Z',
            base_env: { OPENAI_TARGET_API_URL: 'http://127.0.0.1:9999/v1' },
          }),
          'utf8',
        );

        const routed = installNativeRoute('pi', proxyUrl);
        expect(routed.ok, routed.detail).toBe(true);
        expect(
          JSON.parse(readFileSync(path.join(home, '.pi', 'agent', 'models.json'), 'utf8')).providers.magpie.baseUrl,
        ).toBe('http://127.0.0.1:9911/v1');
      } finally {
        if (previousUrl === undefined) delete process.env.TERSIO_HEADROOM_PROXY_URL;
        else process.env.TERSIO_HEADROOM_PROXY_URL = previousUrl;
      }
    }));
  test('a rewrite by another writer clears the record instead of fighting it', () =>
    withHome((home) => {
      piHome(home);
      expect(installNativeRoute('pi', PROXY).ok).toBe(true);
      const modelsFile = path.join(home, '.pi', 'agent', 'models.json');
      const data = JSON.parse(readFileSync(modelsFile, 'utf8'));
      // A gateway reconnected and put its own endpoint back.
      data.providers.magpie.baseUrl = 'http://127.0.0.1:3425/v1';
      writeFileSync(modelsFile, JSON.stringify(data, null, 2), 'utf8');

      expect(removeNativeRoute('pi').ok).toBe(true);
      expect(hasNativeRoute('pi')).toBe(false);
      expect(JSON.parse(readFileSync(modelsFile, 'utf8')).providers.magpie.baseUrl).toBe('http://127.0.0.1:3425/v1');

      // The next install routes it again, so drift is one command away from repair.
      expect(installNativeRoute('pi', PROXY).ok).toBe(true);
      expect(readHeadroomRoute('pi', PROXY).routed).toBe(true);
    }));

  test('routes PiG from its own agent directory', () =>
    withHome((home) => {
      const dir = path.join(home, '.pig', 'agent');
      const previousDir = process.env.PIG_CODING_AGENT_DIR;
      process.env.PIG_CODING_AGENT_DIR = dir;
      try {
        piLikeHome(dir);
        headroomManifest(home, { OPENAI_TARGET_API_URL: 'http://127.0.0.1:3425/v1' });
        const routed = installNativeRoute('pig', PROXY);
        expect(routed.ok).toBe(true);
        const modelsFile = path.join(dir, 'models.json');
        expect(JSON.parse(readFileSync(modelsFile, 'utf8')).providers.magpie.baseUrl).toBe('http://127.0.0.1:8787/v1');
        expect(readHeadroomRoute('pig', PROXY).routed).toBe(true);
        expect(removeNativeRoute('pig').ok).toBe(true);
        expect(JSON.parse(readFileSync(modelsFile, 'utf8')).providers.magpie.baseUrl).toBe('http://127.0.0.1:3425/v1');
      } finally {
        if (previousDir === undefined) delete process.env.PIG_CODING_AGENT_DIR;
        else process.env.PIG_CODING_AGENT_DIR = previousDir;
      }
    }));

  test('routes every dsh file that owns the active provider', () =>
    withHome((home) => {
      dshHome(home);
      headroomManifest(home, { OPENAI_TARGET_API_URL: 'http://127.0.0.1:3425/v1' });
      const routed = installNativeRoute('dsh', PROXY);
      expect(routed.ok).toBe(true);
      const settings = readFileSync(path.join(home, '.dsh', 'settings.yaml'), 'utf8');
      const profile = readFileSync(path.join(home, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8');
      expect(settings).toContain('baseURL: http://127.0.0.1:8787/v1');
      expect(profile).toContain('baseURL: http://127.0.0.1:8787/v1');
      expect(readHeadroomRoute('dsh', PROXY).routed).toBe(true);

      const removed = removeNativeRoute('dsh');
      expect(removed.ok).toBe(true);
      expect(readFileSync(path.join(home, '.dsh', 'settings.yaml'), 'utf8')).toContain(
        'baseURL: http://127.0.0.1:3425/v1',
      );
      expect(readFileSync(path.join(home, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8')).toContain(
        'baseURL: http://127.0.0.1:3425/v1',
      );
    }));

  test('refuses a route when Headroom forwards to another provider', () =>
    withHome((home) => {
      piHome(home);
      expect(installNativeRoute('pi', PROXY).ok).toBe(true);
      expect(removeNativeRoute('pi').ok).toBe(true);

      headroomManifest(home, { OPENAI_TARGET_API_URL: 'http://127.0.0.1:9999/v1' });
      const refused = installNativeRoute('pi', PROXY);
      expect(refused.ok).toBe(false);
      expect(refused.detail).toContain('not Headroom');
      const models = JSON.parse(readFileSync(path.join(home, '.pi', 'agent', 'models.json'), 'utf8'));
      expect(models.providers.magpie.baseUrl).toBe('http://127.0.0.1:3425/v1');
    }));

  test('refuses an Anthropic route when Headroom names no Anthropic upstream', () =>
    withHome((home) => {
      piHome(home);
      const modelsFile = path.join(home, '.pi', 'agent', 'models.json');
      const data = JSON.parse(readFileSync(modelsFile, 'utf8'));
      data.providers.magpie = { api: 'anthropic-messages', baseUrl: 'http://127.0.0.1:3425' };
      writeFileSync(modelsFile, JSON.stringify(data, null, 2), 'utf8');
      // The manifest only names the OpenAI upstream, so Anthropic traffic would leave for the default API.
      const refused = installNativeRoute('pi', PROXY);
      expect(refused.ok).toBe(false);
      expect(refused.detail).toContain('--anthropic-api-url');
      expect(JSON.parse(readFileSync(modelsFile, 'utf8')).providers.magpie.baseUrl).toBe('http://127.0.0.1:3425');

      headroomManifest(home, { ANTHROPIC_TARGET_API_URL: 'http://127.0.0.1:3425' });
      expect(installNativeRoute('pi', PROXY).ok).toBe(true);
    }));

  test('Anthropic providers use the proxy root', () => {
    expect(nativeProxyUrl('anthropic-messages', PROXY)).toBe('http://127.0.0.1:8787');
    expect(nativeProxyUrl('openai-completions', PROXY)).toBe('http://127.0.0.1:8787/v1');
  });

  test('leaves a hand-set route alone when Tersio has no record', () =>
    withHome((home) => {
      piHome(home);
      const modelsFile = path.join(home, '.pi', 'agent', 'models.json');
      const data = JSON.parse(readFileSync(modelsFile, 'utf8'));
      data.providers.magpie.baseUrl = 'http://127.0.0.1:8787/v1';
      writeFileSync(modelsFile, JSON.stringify(data, null, 2), 'utf8');
      expect(removeNativeRoute('pi').ok).toBe(true);
      expect(JSON.parse(readFileSync(modelsFile, 'utf8')).providers.magpie.baseUrl).toBe('http://127.0.0.1:8787/v1');
    }));
});

describe('upstreams the shared proxy must forward', () => {
  beforeEach(() => {
    for (const name of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL', 'TERSIO_HEADROOM_PROXY_URL'])
      vi.stubEnv(name, undefined);
  });

  const piModels = (home: string): string => path.join(home, '.pi', 'agent', 'models.json');
  const rewritePiProvider = (home: string, provider: Record<string, string>): void => {
    const data = JSON.parse(readFileSync(piModels(home), 'utf8'));
    data.providers.magpie = provider;
    writeFileSync(piModels(home), JSON.stringify(data), 'utf8');
  };
  const codexFile = (home: string, name: string, body: string): void => {
    mkdirSync(path.join(home, '.codex'), { recursive: true });
    writeFileSync(path.join(home, '.codex', name), body, 'utf8');
  };

  test('a routed host keeps its recorded upstream', () =>
    withHome((home) => {
      piHome(home);
      expect(installNativeRoute('pi', PROXY).ok).toBe(true);
      expect(routedHeadroomUpstreams()).toEqual({
        upstreams: { openai: 'http://127.0.0.1:3425/v1' },
        unknown: [],
        conflict: null,
      });
    }));

  test('two hosts with different upstreams conflict', () =>
    withHome((home) => {
      piHome(home);
      expect(installNativeRoute('pi', PROXY).ok).toBe(true);
      codexFile(home, 'config.toml', 'openai_base_url = "https://user:pw@other.example/v1"\n');
      const needs = routedHeadroomUpstreams('codex');
      expect(needs.upstreams).toEqual({});
      expect(needs.conflict).toContain('pi');
      expect(needs.conflict).toContain('codex');
      expect(needs.conflict).not.toContain('pw');
    }));

  test('a hand-made route is unknown', () =>
    withHome((home) => {
      piHome(home);
      rewritePiProvider(home, { api: 'openai-completions', baseUrl: 'http://127.0.0.1:8787/v1' });
      expect(routedHeadroomUpstreams().unknown).toEqual(['pi']);
    }));

  test('Codex and Claude default to the public APIs', () =>
    withHome(() => {
      expect(headroomRouteUpstreams('codex')).toEqual({ openai: 'https://api.openai.com' });
      expect(headroomRouteUpstreams('claude')).toEqual({ anthropic: 'https://api.anthropic.com' });
    }));

  test('a ChatGPT login needs no OpenAI upstream', () =>
    withHome((home) => {
      codexFile(home, 'auth.json', JSON.stringify({ OPENAI_API_KEY: null, tokens: { access_token: 'x' } }));
      expect(headroomRouteUpstreams('codex')).toEqual({});
      codexFile(home, 'auth.json', JSON.stringify({ OPENAI_API_KEY: 'k', tokens: { access_token: 'x' } }));
      expect(headroomRouteUpstreams('codex')).toEqual({ openai: 'https://api.openai.com' });
    }));

  test('an Anthropic Pi provider asks for the Anthropic upstream', () =>
    withHome((home) => {
      piHome(home);
      rewritePiProvider(home, { api: 'anthropic-messages', baseUrl: 'http://127.0.0.1:3425' });
      expect(headroomRouteUpstreams('pi')).toEqual({ anthropic: 'http://127.0.0.1:3425' });
    }));

  test('a native route reads only its own dialect', () =>
    withHome((home) => {
      piLikeHome(path.join(home, '.pi', 'agent'));
      vi.mocked(liveHeadroomUpstreams).mockImplementation((_port, required) =>
        required?.length === 1 && required[0] === 'openai' ? { openai: 'http://127.0.0.1:3425/v1' } : null,
      );
      try {
        const routed = installNativeRoute('pi', PROXY);
        expect(routed.ok, routed.detail).toBe(true);
      } finally {
        vi.mocked(liveHeadroomUpstreams).mockImplementation(() => null);
      }
    }));

  const claudeBinary = (home: string, body: string): void => {
    vi.stubEnv('TERSIO_HEADROOM_BIN', fakeExecutable(path.join(home, 'fake-bin'), 'headroom', body, 'exit /b 0'));
  };

  test.skipIf(process.platform === 'win32')('Claude gets its own base URL back', () =>
    withHome(async (home) => {
      const dir = path.join(home, '.claude');
      mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'settings.json');
      writeFileSync(file, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gw.example' } }), 'utf8');
      claudeBinary(
        home,
        `case "$1" in
  init) printf '{"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:8787"}}\\n' > "$HOME/.claude/settings.json" ;;
  unwrap) printf '{"env":{}}\\n' > "$HOME/.claude/settings.json" ;;
esac
exit 0`,
      );
      const on = await routeHostOn('claude', PROXY);
      expect(on.ok, on.detail).toBe(true);
      expect(headroomRouteUpstreams('claude')).toEqual({ anthropic: 'https://gw.example' });
      const off = await routeHostOff('claude');
      expect(off.ok, off.detail).toBe(true);
      expect(JSON.parse(readFileSync(file, 'utf8')).env.ANTHROPIC_BASE_URL).toBe('https://gw.example');
      expect(storedState().headroomRoutes?.claude).toBeUndefined();
    }),
  );

  test.skipIf(process.platform === 'win32')('a failed Claude init leaves no record', () =>
    withHome(async (home) => {
      claudeBinary(home, 'exit 1');
      expect((await routeHostOn('claude', PROXY)).ok).toBe(false);
      expect(storedState().headroomRoutes?.claude).toBeUndefined();
    }),
  );

  test.skipIf(process.platform === 'win32')('a provider chosen after routing survives Codex on and off', () =>
    withHome(async (home) => {
      vi.stubEnv('CODEX_HOME', path.join(home, '.codex'));
      claudeBinary(home, 'exit 0');
      codexFile(
        home,
        'config.toml',
        `model_provider = "bar"
openai_base_url = "http://127.0.0.1:8787/v1"

[model_providers.foo]
base_url = "http://127.0.0.1:8787/v1"

[model_providers.bar]
base_url = "https://bar.example/v1"
`,
      );
      const backupFile = path.join(home, '.tersio', 'headroom-codex.json');
      mkdirSync(path.dirname(backupFile), { recursive: true });
      writeFileSync(
        backupFile,
        JSON.stringify({
          modelProvider: 'foo',
          modelProviderPresent: true,
          provider: 'foo',
          providerBaseUrl: 'https://foo.example/v1',
          providerBaseUrlPresent: true,
          openaiBaseUrl: null,
          openaiBaseUrlPresent: false,
        }),
        'utf8',
      );
      const config = (): string => readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');

      const on = await routeHostOn('codex', PROXY);
      expect(on.ok, on.detail).toBe(true);
      expect(config()).toContain('model_provider = "bar"');
      expect(config()).toContain('[model_providers.bar]\nbase_url = "http://127.0.0.1:8787/v1"');
      expect(config()).toContain('[model_providers.foo]\nbase_url = "https://foo.example/v1"');
      expect(JSON.parse(readFileSync(backupFile, 'utf8')).provider).toBe('bar');

      const off = await routeHostOff('codex');
      expect(off.ok, off.detail).toBe(true);
      expect(config()).toContain('model_provider = "bar"');
      expect(config()).toContain('[model_providers.bar]\nbase_url = "https://bar.example/v1"');
      expect(config()).not.toContain('openai_base_url');
      expect(existsSync(backupFile)).toBe(false);
    }),
  );
});

test('a durable host with no headroom block is never invented by the repair', async () => {
  await withHome(async (home) => {
    const omp = path.join(home, '.omp', 'agent');
    mkdirSync(omp, { recursive: true });
    // A gateway points the agent at itself and headroom never wrote a block here.
    writeFileSync(
      path.join(omp, 'models.yml'),
      'providers:\n  magpie:\n    baseUrl: http://127.0.0.1:3425/v1\n    models:\n    - id: demo-model\n',
      'utf8',
    );
    writeFileSync(path.join(omp, 'config.yml'), 'modelRoles:\n  default: magpie/demo-model\n', 'utf8');
    const previousUrl = process.env.TERSIO_HEADROOM_PROXY_URL;
    process.env.TERSIO_HEADROOM_PROXY_URL = PROXY;
    try {
      const before = readFileSync(path.join(omp, 'models.yml'), 'utf8');
      const result = await repairHeadroomRoute('omp');
      expect(result.ok).toBe(false);
      expect(result.detail).toContain('Headroom is disabled for OMP');
      const attempt = await routeHostOn('omp', PROXY);
      expect(attempt.ok).toBe(false);
      expect(attempt.detail).toContain('Headroom is disabled for OMP');
      expect(readFileSync(path.join(omp, 'models.yml'), 'utf8')).toBe(before);
    } finally {
      if (previousUrl === undefined) delete process.env.TERSIO_HEADROOM_PROXY_URL;
      else process.env.TERSIO_HEADROOM_PROXY_URL = previousUrl;
    }
  });
});

test.each(['', '    # tersio-headroom-upstream: https://api.commandcode.ai/provider\n'])(
  'an existing OMP route stays unchanged (marker: %s)',
  async (marker) =>
    withHome(async (home) => {
      // The running proxy may serve another provider; OMP selects this provider through request headers.
      const omp = path.join(home, '.omp', 'agent');
      mkdirSync(omp, { recursive: true });
      const models = `providers:\n  commandcode:\n    api: anthropic-messages\n${marker}    baseUrl: http://127.0.0.1:8787\n    models:\n    - id: claude-demo\n`;
      writeFileSync(path.join(omp, 'models.yml'), models, 'utf8');
      writeFileSync(path.join(omp, 'config.yml'), 'modelRoles:\n  default: commandcode/claude-demo\n', 'utf8');
      const result = await routeHostOn('omp', PROXY);
      expect(result.ok, result.detail).toBe(false);
      expect(result.detail).toContain('Headroom is disabled for OMP');
      const repaired = await repairHeadroomRoute('omp', PROXY);
      expect(repaired.ok, repaired.detail).toBe(false);
      expect(repaired.detail).toContain('Headroom is disabled for OMP');
      expect(readFileSync(path.join(omp, 'models.yml'), 'utf8')).toBe(models);
    }),
);

test('the machine knows which agents a shared proxy is already serving', () =>
  withHome((home) => {
    piHome(home);
    expect(headroomRoutedHosts()).toEqual([]);
    expect(installNativeRoute('pi', PROXY).ok).toBe(true);
    expect(headroomRoutedHosts()).toEqual(['pi']);
    // A repointing change asks what it would break, not counting itself.
    expect(headroomRoutedHosts('pi')).toEqual([]);
    expect(removeNativeRoute('pi').ok).toBe(true);
    expect(headroomRoutedHosts()).toEqual([]);
  }));

test('route inspection checks other OMP profiles and propagates invalid profile errors', () =>
  withHome((home) => {
    const previous = process.env.OMP_PROFILE;
    delete process.env.OMP_PROFILE;
    try {
      const dir = path.join(home, '.omp', 'profiles', 'work', 'agent');
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'models.yml'), 'providers:\n  example:\n    baseUrl: http://127.0.0.1:8787/v1\n');
      expect(headroomRoutedHosts('omp')).toContain('omp');
      process.env.OMP_PROFILE = '../invalid';
      expect(() => headroomRoutedHosts()).toThrow('Invalid OMP profile');
    } finally {
      if (previous === undefined) delete process.env.OMP_PROFILE;
      else process.env.OMP_PROFILE = previous;
    }
  }));

test('static OMP routes strand other hosts only on a real upstream mismatch', () =>
  withHome((home) => {
    vi.stubEnv('PI_CODING_AGENT_DIR', path.join(home, '.omp', 'agent'));
    vi.stubEnv('PI_CONFIG_DIR', '.omp');
    vi.stubEnv('OMP_PROFILE', undefined);
    const dir = path.join(home, '.omp', 'profiles', 'work', 'agent');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'models.yml'), 'providers:\n  fallback:\n    baseUrl: http://127.0.0.1:8787/v1\n');
    // No live proxy: nothing repoints, so a Pi start proceeds on its own config.
    expect(headroomRestartConflict('pi', {}, null)).toBeNull();
    expect(headroomRestartConflict('pi', { openai: 'https://other.example/v1' }, null)).toBeNull();
    // A matching live upstream strands nobody, whatever the static OMP routes say.
    expect(
      headroomRestartConflict('pi', { openai: 'https://other.example/v1' }, { openai: 'https://other.example/v1' }),
    ).toBeNull();
    expect(headroomRestartConflict('pi', {}, { openai: 'https://other.example/v1' })).toBeNull();
    // A repoint strands the static OMP routes like any durable route.
    expect(
      headroomRestartConflict('pi', { openai: 'https://other.example/v1' }, { openai: 'https://live.example/v1' }),
    ).toContain('omp');
  }));

test('dashboard starts runtime and route beside static OMP routes but still restores an OMP route', async () => {
  await withHome(async (home) => {
    vi.stubEnv('PI_CODING_AGENT_DIR', path.join(home, '.omp', 'agent'));
    vi.stubEnv('PI_CONFIG_DIR', '.omp');
    vi.stubEnv('OMP_PROFILE', undefined);
    vi.stubEnv('TERSIO_HEADROOM_PROXY_URL', PROXY);
    const bin = fakeExecutable(path.join(home, 'bin'), 'headroom', 'exit 0', 'exit /b 0');
    vi.stubEnv('TERSIO_HEADROOM_BIN', bin);
    const dir = path.join(home, '.omp', 'agent');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'models.yml');
    writeFileSync(
      file,
      'providers:\n  commandcode:\n    # tersio-headroom-upstream: https://provider.example/v1\n    baseUrl: http://127.0.0.1:8787/v1\n',
    );
    const ensureRuntime = vi.fn<() => Promise<{ ok: boolean; detail: string }>>(async () => ({
      ok: true,
      detail: 'started',
    }));
    const responses: Array<{ code: number; body: Record<string, unknown> }> = [];
    let body: Record<string, unknown> = {};
    const ctx: HeadroomRouteCtx = {
      json: (_res, code, value) => responses.push({ code, body: value as Record<string, unknown> }),
      bodyOf: async () => body,
      spawnHeadroomInstall: () => false,
      headroomInstallState: () => ({ startedAt: 0, code: null, error: null }),
      ensureRuntime,
    };
    const request = async (url: string) =>
      handleHeadroomRoutes({ url, method: 'POST' } as http.IncomingMessage, {} as http.ServerResponse, ctx);
    await request('/api/headroom/runtime');
    body = { name: 'pi', on: true };
    await request('/api/headroom/route');
    // A static OMP route no longer blocks a Pi start; only a real repoint strands it.
    expect(ensureRuntime).toHaveBeenCalled();
    expect(responses[0].body.ok).toBe(true);
    expect(responses[1].body.error ?? '').not.toContain('existing OMP routes');
    body = { name: 'omp', on: false };
    await request('/api/headroom/route');
    expect(responses[2].body.ok).toBe(true);
    expect(readFileSync(file, 'utf8')).toContain('baseUrl: https://provider.example/v1');
  });
});

test.skipIf(process.platform === 'win32')('Claude Code uses Headroom own durable writer, not an endpoint swap', () =>
  withHome(async (home) => {
    const dir = path.join(home, '.claude');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'settings.json');
    writeFileSync(file, JSON.stringify({ env: {} }, null, 2), 'utf8');
    const omp = path.join(home, '.omp', 'agent');
    mkdirSync(omp, { recursive: true });
    const models = path.join(omp, 'models.yml');
    writeFileSync(
      models,
      'providers:\n  magpie:\n    baseUrl: http://127.0.0.1:3425/v1\n    models:\n    - id: demo-model\n',
      'utf8',
    );
    writeFileSync(path.join(omp, 'config.yml'), 'modelRoles:\n  default: magpie/demo-model\n', 'utf8');
    const before = readFileSync(models, 'utf8');
    const bin = fakeExecutable(
      path.join(home, 'fake-bin'),
      'headroom',
      `case "$1" in
  init)
    port=""
    while [ $# -gt 0 ]; do if [ "$1" = "--port" ]; then shift; port="$1"; fi; shift; done
    mkdir -p "$HOME/.claude"
    printf '{"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:%s"}}\\n' "$port" > "$HOME/.claude/settings.json"
    ;;
  unwrap)
    printf '{"env":{}}\\n' > "$HOME/.claude/settings.json"
    ;;
esac
exit 0`,
      'exit /b 0',
    );
    const previous = process.env.TERSIO_HEADROOM_BIN;
    process.env.TERSIO_HEADROOM_BIN = bin;
    try {
      const on = await routeHostOn('claude', PROXY);
      expect(on.ok, on.detail).toBe(true);
      expect(readHeadroomRoute('claude', PROXY).routed).toBe(true);
      expect(readFileSync(models, 'utf8')).toBe(before);

      const off = await routeHostOff('claude');
      expect(off.ok, off.detail).toBe(true);
      expect(readHeadroomRoute('claude', PROXY).routed).toBe(false);
      expect(JSON.parse(readFileSync(file, 'utf8')).env.ANTHROPIC_BASE_URL).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.TERSIO_HEADROOM_BIN;
      else process.env.TERSIO_HEADROOM_BIN = previous;
    }
  }),
);
