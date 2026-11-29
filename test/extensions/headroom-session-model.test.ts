import {afterEach, expect, test, vi} from 'vitest';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import headroomExtension from '../../extensions/headroom/index.ts';
import type {AgentModel, ExtensionApi, ExtensionCtx} from '../../extensions/shared/types.ts';
import type * as HeadroomRuntime from '../../extensions/shared/headroom-runtime.ts';
import {sqliteExec} from '../../extensions/shared/sqlite.ts';
import {fakeExecutable, withHome} from '../helpers/env.ts';

const runtime = vi.hoisted(() => ({
  live: { anthropic: 'https://api.anthropic.com', openai: 'https://api.openai.com' },
  ensure: vi.fn<typeof HeadroomRuntime.ensureHeadroomRuntime>(async () => ({ ok: true, detail: 'ready' })),
}));
vi.mock('../../extensions/shared/headroom-runtime.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof HeadroomRuntime>()),
  ensureHeadroomRuntime: runtime.ensure,
  liveHeadroomUpstreams: () => runtime.live,
  touchHeadroomLease: vi.fn<typeof HeadroomRuntime.touchHeadroomLease>(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  runtime.ensure.mockClear();
});

async function fixture(run: (dir: string) => Promise<void>): Promise<void> {
  await withHome(async (home) => {
    const dir = path.join(home, '.omp', 'agent');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'config.yml'), 'modelRoles:\n  default: commandcode/demo\n');
    writeFileSync(
      path.join(dir, 'models.yml'),
      'providers:\n  commandcode:\n    tersio-headroom-upstream: https://api.commandcode.ai/provider\n    baseUrl: http://127.0.0.1:8787/v1\n',
    );
    const models = [
      {
        id: 'demo',
        provider: 'commandcode',
        api: 'anthropic-messages',
        baseUrl: 'https://api.commandcode.ai/provider',
      },
      {
        id: 'fast',
        provider: 'commandcode',
        api: 'openai-completions',
        baseUrl: 'https://api.commandcode.ai/provider/v1',
      },
    ];
    const codex = [
      {
        id: 'codex-demo',
        provider: 'openai-codex',
        api: 'openai-codex-responses',
        baseUrl: 'https://chatgpt.com/backend-api',
      },
    ];
    const gemini = [
      {
        id: 'gemini-demo',
        provider: 'google-antigravity',
        api: 'google-gemini-cli',
        baseUrl: 'https://daily-cloudcode-pa.googleapis.com',
      },
    ];
    sqliteExec(
      path.join(dir, 'models.db'),
      `create table model_cache(provider_id text, models text); insert into model_cache values ('commandcode', '${JSON.stringify(models)}'), ('openai-codex', '${JSON.stringify(codex)}'), ('google-antigravity', '${JSON.stringify(gemini)}');`,
    );
    const previous = {
      agent: process.env.PI_CODING_AGENT_DIR,
      bin: process.env.TERSIO_HEADROOM_BIN,
      url: process.env.TERSIO_HEADROOM_PROXY_URL,
    };
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.TERSIO_HEADROOM_BIN = fakeExecutable(path.join(home, 'bin'), 'headroom', 'exit 0', 'exit /b 0');
    process.env.TERSIO_HEADROOM_PROXY_URL = 'http://127.0.0.1:8787/';
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ready'));
    try {
      await run(dir);
    } finally {
      for (const [key, value] of [
        ['PI_CODING_AGENT_DIR', previous.agent],
        ['TERSIO_HEADROOM_BIN', previous.bin],
        ['TERSIO_HEADROOM_PROXY_URL', previous.url],
      ]) {
        if (value === undefined) delete process.env[key!];
        else process.env[key!] = value;
      }
    }
  });
}

function harness(initial: AgentModel | undefined, includeAbort = true) {
  let current = initial;
  const on = vi.fn<ExtensionApi['on']>();
  const setModel = vi.fn<NonNullable<ExtensionApi['setModel']>>(async (model) => {
    current = model;
    return true;
  });
  const notify = vi.fn<(message: string, level?: string) => void>();
  const setThinkingLevel = vi.fn<(level: string) => void>();
  const abort = vi.fn<() => void>();
  const ctx: ExtensionCtx & { abort?: () => void } = {
    model: initial,
    models: { current: () => current },
    ui: { notify },
    sessionManager: { getBranch: () => [{ type: 'custom', customType: 'headroom-mode', data: { mode: 'on' } }] },
  };
  if (includeAbort) ctx.abort = abort;
  headroomExtension({ hostId: 'omp', on, setModel, getThinkingLevel: () => 'high', setThinkingLevel });
  return {
    ctx,
    setModel,
    notify,
    setThinkingLevel,
    abort,
    select: (model: AgentModel) => {
      current = model;
    },
    emit: (event: string) => on.mock.calls.find(([name]) => name === event)?.[1]({ systemPrompt: ['base'] }, ctx),
  };
}

test('routes the live Codex selection without changing the saved CommandCode default or its upstream', async () => {
  await fixture(async (dir) => {
    const h = harness({
      id: 'demo',
      provider: 'commandcode',
      api: 'anthropic-messages',
      baseUrl: 'http://127.0.0.1:8787/v1',
    });
    await h.emit('session_start');
    h.select({
      id: 'codex-demo',
      provider: 'openai-codex',
      api: 'openai-codex-responses',
      baseUrl: 'https://chatgpt.com/backend-api',
      reasoning: true,
    });
    const result = await h.emit('before_agent_start');
    expect(h.setModel).toHaveBeenLastCalledWith(
      expect.objectContaining({ provider: 'openai-codex', baseUrl: 'http://127.0.0.1:8787/v1', reasoning: true }),
    );
    expect(h.setThinkingLevel).toHaveBeenLastCalledWith('high');
    const models = readFileSync(path.join(dir, 'models.yml'), 'utf8');
    expect(models).toContain('  openai-codex:\n');
    expect(models).toContain('api: openai-codex-responses');
    expect(models).not.toContain('# tersio-headroom-upstream: http://127.0.0.1:8787');
    expect(readFileSync(path.join(dir, 'config.yml'), 'utf8')).toBe('modelRoles:\n  default: commandcode/demo\n');
    expect(JSON.stringify(result)).toContain('openai-codex/codex-demo');
  });
});

test('routes a legacy Gemini CLI model without writing the removed API into models.yml', async () => {
  await fixture(async (dir) => {
    const h = harness({
      id: 'demo',
      provider: 'commandcode',
      api: 'anthropic-messages',
      baseUrl: 'http://127.0.0.1:8787/v1',
    });
    await h.emit('session_start');
    h.select({
      id: 'gemini-demo',
      provider: 'google-antigravity',
      api: 'google-gemini-cli',
      baseUrl: 'https://daily-cloudcode-pa.googleapis.com',
    });
    h.setModel.mockClear();
    await h.emit('before_agent_start');
    expect(h.setModel).toHaveBeenLastCalledWith(
      expect.objectContaining({
        provider: 'google-antigravity',
        baseUrl: 'http://127.0.0.1:8787',
        headers: { 'x-headroom-base-url': 'https://daily-cloudcode-pa.googleapis.com' },
      }),
    );
    const models = readFileSync(path.join(dir, 'models.yml'), 'utf8');
    expect(models).toContain(
      '  google-antigravity:\n    # tersio-headroom-upstream: https://daily-cloudcode-pa.googleapis.com\n    baseUrl: http://127.0.0.1:8787\n',
    );
    expect(models).not.toContain('api: google-gemini-cli');
    expect(h.notify).not.toHaveBeenCalledWith(expect.stringContaining('leaving its endpoint unchanged'), 'warning');
  });
});

test('routes a native fallback with its own upstream and preserves resolved authentication headers', async () => {
  await fixture(async (dir) => {
    writeFileSync(path.join(dir, 'config.yml'), 'modelRoles:\n  default: openai-codex/codex-demo\n');
    const primary: AgentModel = {
      id: 'codex-demo',
      provider: 'openai-codex',
      api: 'openai-codex-responses',
      baseUrl: 'https://chatgpt.com/backend-api',
    };
    const fallback: AgentModel = {
      id: 'fast',
      provider: 'commandcode',
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:8787/v1',
      headers: { 'x-team': 'project' },
      resolveHeaders: async () => ({ authorization: 'fixture-token', 'x-headroom-base-url': 'https://wrong.invalid' }),
    };
    const h = harness(primary);
    await h.emit('session_start');
    h.select(fallback);
    await h.emit('retry_fallback_applied');
    const routed = h.ctx.models?.current();
    expect(routed?.baseUrl).toBe('http://127.0.0.1:8787/v1');
    expect(await routed?.resolveHeaders?.()).toEqual({
      'x-team': 'project',
      authorization: 'fixture-token',
      'x-headroom-base-url': 'https://api.commandcode.ai/provider',
    });
    const codex = h.setModel.mock.calls.find(([model]) => model.provider === 'openai-codex')?.[0];
    expect((await codex?.resolveHeaders?.())?.['x-headroom-base-url']).toBeUndefined();
    expect(readFileSync(path.join(dir, 'config.yml'), 'utf8')).toBe(
      'modelRoles:\n  default: openai-codex/codex-demo\n',
    );
  });
});

test('aborts a routed provider request when the Headroom executable is unavailable', async () => {
  await fixture(async (dir) => {
    const h = harness(undefined);
    await h.emit('session_start');
    h.select({
      id: 'demo',
      provider: 'commandcode',
      api: 'anthropic-messages',
      baseUrl: 'http://127.0.0.1:8787/v1',
      headers: { 'x-headroom-base-url': 'https://api.commandcode.ai/provider' },
    });
    process.env.TERSIO_HEADROOM_BIN = path.join(dir, 'missing-headroom');

    await h.emit('before_provider_request');

    expect(h.abort).toHaveBeenCalledOnce();
    expect(h.notify).toHaveBeenCalledWith(
      expect.stringContaining('Headroom executable is unavailable; request aborted.'),
      'warning',
    );
  });
});

test('aborts a routed provider request when proxy readiness fails', async () => {
  await fixture(async () => {
    const h = harness(undefined);
    await h.emit('session_start');
    h.select({
      id: 'demo',
      provider: 'commandcode',
      api: 'anthropic-messages',
      baseUrl: 'http://127.0.0.1:8787/v1',
      headers: { 'x-headroom-base-url': 'https://api.commandcode.ai/provider' },
    });
    runtime.ensure.mockResolvedValueOnce({ ok: false, detail: 'proxy offline' });

    await h.emit('before_provider_request');

    expect(h.abort).toHaveBeenCalledOnce();
    expect(h.notify).toHaveBeenCalledWith('Headroom: proxy offline; request aborted.', 'warning');
  });
});

test('leaves a request alone when its API cannot route through Headroom', async () => {
  await fixture(async () => {
    const h = harness(undefined);
    await h.emit('session_start');
    h.select({ id: 'fallback', provider: 'custom', api: 'custom-api', baseUrl: 'https://api.example.com' });
    await h.emit('retry_fallback_applied');

    await h.emit('before_provider_request');

    // No route can exist for this API, so the mode has nothing to enforce; the request must still reach the model.
    expect(h.abort).not.toHaveBeenCalled();
    expect(h.notify).toHaveBeenCalledWith(
      'Headroom: custom uses custom-api; leaving its endpoint unchanged.',
      'warning',
    );
  });
});

test('routes a compatible provider with no models.yml block, then aborts that one request instead of bypassing', async () => {
  await fixture(async (dir) => {
    sqliteExec(
      path.join(dir, 'models.db'),
      `insert into model_cache values ('openrouter', '[{"id":"free","provider":"openrouter","api":"openai-completions","baseUrl":"https://openrouter.ai/api/v1"}]');`,
    );
    const h = harness(undefined);
    await h.emit('session_start');
    h.select({
      id: 'free',
      provider: 'openrouter',
      api: 'openai-completions',
      baseUrl: 'https://openrouter.ai/api/v1',
    });

    await h.emit('before_provider_request');

    // This request's endpoint was built before the hook, so it must not be sent direct while the mode says proxied.
    expect(h.abort).toHaveBeenCalledOnce();
    expect(h.notify).toHaveBeenCalledWith(
      expect.stringContaining('openrouter/free (openai-completions) was not routed through the Headroom proxy'),
      'warning',
    );
    expect(h.setModel).toHaveBeenLastCalledWith(
      expect.objectContaining({
        provider: 'openrouter',
        baseUrl: expect.stringMatching(/^http:\/\/127\.0\.0\.1:8787/),
      }),
    );
    expect(readFileSync(path.join(dir, 'models.yml'), 'utf8')).toContain('  openrouter:\n');

    // The abort exists to keep this one request off the wire; the route it wrote must serve the resend.
    h.abort.mockClear();
    await h.emit('before_provider_request');
    expect(h.abort).not.toHaveBeenCalled();
  });
});

test('reports when a host lacks the abort API instead of claiming the request was blocked', async () => {
  await fixture(async (dir) => {
    const h = harness(undefined, false);
    await h.emit('session_start');
    h.select({
      id: 'demo',
      provider: 'commandcode',
      api: 'anthropic-messages',
      baseUrl: 'http://127.0.0.1:8787/v1',
      headers: { 'x-headroom-base-url': 'https://api.commandcode.ai/provider' },
    });
    process.env.TERSIO_HEADROOM_BIN = path.join(dir, 'missing-headroom');

    await h.emit('before_provider_request');

    expect(h.abort).not.toHaveBeenCalled();
    expect(h.notify).toHaveBeenCalledWith(
      expect.stringContaining('this host has no verified active-operation abort API, so the request may continue.'),
      'warning',
    );
  });
});

test.each(['on', 'off'] as const)(
  'aborts a pre-routed side model without an upstream header when mode is %s',
  async (mode) => {
    await fixture(async () => {
      const h = harness({
        id: 'codex-demo',
        provider: 'openai-codex',
        api: 'openai-codex-responses',
        baseUrl: 'http://127.0.0.1:8787/v1',
      });
      h.ctx.sessionManager = {
        getBranch: () => [{ type: 'custom', customType: 'headroom-mode', data: { mode } }],
      };
      await h.emit('session_start');
      const selected = h.ctx.models?.current();
      h.ctx.model = {
        id: 'fast',
        provider: 'commandcode',
        api: 'openai-completions',
        baseUrl: 'http://127.0.0.1:8787/v1',
        resolveHeaders: async () => ({ 'x-headroom-base-url': 'https://api.commandcode.ai/provider' }),
      };
      h.setModel.mockClear();

      await h.emit('before_provider_request');

      expect(h.abort).toHaveBeenCalledOnce();
      expect(h.notify).toHaveBeenCalledWith(
        'Headroom: commandcode/fast has no valid x-headroom-base-url header; request aborted.',
        'warning',
      );
      expect(h.setModel).not.toHaveBeenCalled();
      expect(h.ctx.models?.current()).toBe(selected);
    });
  },
);

test.each([
  ['blank', { 'x-headroom-base-url': '  ' }],
  ['invalid', { 'x-headroom-base-url': 'not-a-url' }],
  ['proxy endpoint', { 'x-headroom-base-url': 'http://localhost:8787/v1' }],
  ['duplicate', { 'x-headroom-base-url': 'https://api.commandcode.ai', 'X-Headroom-Base-Url': 'https://other.test' }],
] satisfies Array<[string, Record<string, string>]>)(
  'aborts a proxied model with a %s upstream header',
  async (_name, headers) => {
    await fixture(async () => {
      const h = harness(undefined);
      await h.emit('session_start');
      h.select({
        id: 'fast',
        provider: 'commandcode',
        api: 'openai-completions',
        baseUrl: 'http://127.0.0.1:8787/v1',
        headers,
      });

      await h.emit('before_provider_request');

      expect(h.abort).toHaveBeenCalledOnce();
      expect(h.notify).toHaveBeenCalledWith(
        'Headroom: commandcode/fast has no valid x-headroom-base-url header; request aborted.',
        'warning',
      );
    });
  },
);

test('allows a proxied model with a valid static upstream header', async () => {
  await fixture(async () => {
    const h = harness(undefined);
    await h.emit('session_start');
    h.select({
      id: 'fast',
      provider: 'commandcode',
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:8787/v1',
      headers: { 'X-Headroom-Base-Url': 'https://api.commandcode.ai/provider' },
    });

    await h.emit('before_provider_request');

    expect(h.abort).not.toHaveBeenCalled();
  });
});

test('allows a proxied Codex model without an upstream header', async () => {
  await fixture(async () => {
    const h = harness(undefined);
    await h.emit('session_start');
    h.select({
      id: 'codex-demo',
      provider: 'openai-codex',
      api: 'openai-codex-responses',
      baseUrl: 'http://127.0.0.1:8787/v1',
    });

    await h.emit('before_provider_request');

    expect(h.abort).not.toHaveBeenCalled();
  });
});

test('aborts an unrouted side request without changing the selected main model', async () => {
  await fixture(async () => {
    const h = harness({
      id: 'codex-demo',
      provider: 'openai-codex',
      api: 'openai-codex-responses',
      baseUrl: 'https://chatgpt.com/backend-api',
    });
    await h.emit('session_start');
    const selected = h.ctx.models?.current();
    h.ctx.model = {
      id: 'side',
      provider: 'other',
      api: 'openai-completions',
      baseUrl: 'https://other.test/v1',
    };
    h.setModel.mockClear();

    await h.emit('before_provider_request');

    expect(h.abort).toHaveBeenCalledOnce();
    expect(h.notify).toHaveBeenCalledWith(
      'Headroom: other/side (openai-completions) is not routed through the Headroom proxy; request aborted.',
      'warning',
    );
    expect(h.setModel).not.toHaveBeenCalled();
    expect(h.ctx.models?.current()).toBe(selected);
  });
});

test('aborts a proxied model whose upstream header belongs to a different provider', async () => {
  await fixture(async () => {
    const h = harness(undefined);
    await h.emit('session_start');
    h.select({
      id: 'fast',
      provider: 'commandcode',
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:8787/v1',
      headers: { 'x-headroom-base-url': 'https://other.test' },
    });

    await h.emit('before_provider_request');

    expect(h.abort).toHaveBeenCalledOnce();
    expect(h.notify).toHaveBeenCalledWith(
      'Headroom: commandcode/fast has no valid x-headroom-base-url header; request aborted.',
      'warning',
    );
  });
});
