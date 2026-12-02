import {afterEach, expect, test, vi} from 'vitest';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import headroomExtension from '../../extensions/headroom/index.ts';
import type {AgentModel, ExtensionApi, ExtensionCtx} from '../../extensions/shared/types.ts';
import type * as HeadroomRuntime from '../../extensions/shared/headroom-runtime.ts';
import {sqliteExec} from '../../extensions/shared/sqlite.ts';
import {setOmpHostPaths, withResolvers} from '../../extensions/shared/utils.ts';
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
      'providers:\n  commandcode:\n    # tersio-headroom-upstream: https://api.commandcode.ai/provider\n    baseUrl: http://127.0.0.1:8787/v1\n',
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
    const isolated: Record<string, string | undefined> = {
      PI_CODING_AGENT_DIR: dir,
      PI_CONFIG_DIR: '.omp',
      PI_PROFILE: undefined,
      OMP_PROFILE: undefined,
      PIG_HOME: path.join(home, '.pig'),
      PIG_CODING_AGENT_DIR: path.join(home, '.pig', 'agent'),
      PIG_USE_PI_DIRS: undefined,
      CODEX_HOME: path.join(home, '.codex'),
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      DSH_PROFILE: undefined,
      ANTHROPIC_BASE_URL: undefined,
      MOONSHOT_BASE_URL: undefined,
      SAKANA_BASE_URL: undefined,
      FUGU_BASE_URL: undefined,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_DATA_HOME: path.join(home, '.local', 'share'),
      TERSIO_HEADROOM_BIN: fakeExecutable(path.join(home, 'bin'), 'headroom', 'exit 0', 'exit /b 0'),
      TERSIO_HEADROOM_PROXY_URL: 'http://127.0.0.1:8787/',
    };
    const previous = Object.fromEntries(Object.keys(isolated).map((key) => [key, process.env[key]]));
    for (const [key, value] of Object.entries(isolated)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    setOmpHostPaths(dir, path.join(dir, 'models.db'));
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ready'));
    try {
      await run(dir);
    } finally {
      setOmpHostPaths(null);
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
}

function harness(initial: AgentModel | undefined, includeAbort = true) {
  let current = initial;
  const on = vi.fn<ExtensionApi['on']>();
  const registerCommand = vi.fn<NonNullable<ExtensionApi['registerCommand']>>();
  const setModel = vi.fn<NonNullable<ExtensionApi['setModel']>>(async (model) => {
    current = model;
    return true;
  });
  const notify = vi.fn<(message: string, level?: string) => void>();
  const setThinkingLevel = vi.fn<(level: string) => void>();
  const abort = vi.fn<() => void>();
  const ctx: ExtensionCtx & { abort?: () => void } = {
    get model() {
      return current;
    },
    models: { current: () => current },
    ui: { notify },
    sessionManager: { getBranch: () => [{ type: 'custom', customType: 'headroom-mode', data: { mode: 'on' } }] },
  };
  if (includeAbort) ctx.abort = abort;
  headroomExtension({ hostId: 'omp', on, setModel, registerCommand, getThinkingLevel: () => 'high', setThinkingLevel });
  return {
    ctx,
    setModel,
    notify,
    setThinkingLevel,
    abort,
    current: () => current,
    command: (arg: string) => registerCommand.mock.calls.find(([name]) => name === 'headroom')?.[1].handler(arg, ctx),
    select: (model: AgentModel) => {
      current = model;
    },
    emit: (event: string, requestModel?: AgentModel) =>
      on.mock.calls.find(([name]) => name === event)?.[1](
        { systemPrompt: ['base'] },
        requestModel ? { ...ctx, model: requestModel, models: { current: () => requestModel } } : ctx,
      ),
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
    const selection: AgentModel = {
      id: 'codex-demo',
      provider: 'openai-codex',
      api: 'openai-codex-responses',
      baseUrl: 'https://chatgpt.com/backend-api',
      reasoning: true,
    };
    h.select(selection);
    const result = await h.emit('before_agent_start');
    expect(h.current()).toEqual(
      expect.objectContaining({ provider: 'openai-codex', baseUrl: 'http://127.0.0.1:8787/v1', reasoning: true }),
    );
    expect(selection.baseUrl).toBe('https://chatgpt.com/backend-api');
    expect(h.setModel).toHaveBeenLastCalledWith(
      expect.objectContaining({ provider: 'openai-codex', baseUrl: 'http://127.0.0.1:8787/v1' }),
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

test('does not automatically route a legacy Gemini CLI model without a verified Cloud Code upstream', async () => {
  await fixture(async (dir) => {
    const h = harness({
      id: 'demo',
      provider: 'commandcode',
      api: 'anthropic-messages',
      baseUrl: 'http://127.0.0.1:8787/v1',
    });
    await h.emit('session_start');
    h.setModel.mockClear();
    h.select({
      id: 'gemini-demo',
      provider: 'google-antigravity',
      api: 'google-gemini-cli',
      baseUrl: 'https://daily-cloudcode-pa.googleapis.com',
    });
    await h.emit('before_agent_start');
    expect(h.current()).toEqual(
      expect.objectContaining({
        provider: 'google-antigravity',
        baseUrl: 'https://daily-cloudcode-pa.googleapis.com',
      }),
    );
    expect(h.setModel).not.toHaveBeenCalled();
    const models = readFileSync(path.join(dir, 'models.yml'), 'utf8');
    expect(models).not.toContain('google-antigravity');
    expect(h.notify).toHaveBeenCalledWith(
      'Headroom: Cloud Code upstream cannot be verified; turn Headroom off and restore the original endpoint if routed.',
      'warning',
    );
  });
});

test('preserves a pre-routed fallback and its resolved authentication headers', async () => {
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
      headers: { 'x-team': 'project', 'x-headroom-base-url': 'https://api.commandcode.ai/provider' },
      resolveHeaders: async () => ({
        'x-team': 'project',
        authorization: 'fixture-token',
        'x-headroom-base-url': 'https://api.commandcode.ai/provider',
      }),
    };
    const h = harness(primary);
    await h.emit('session_start');
    const codex = h.current();
    h.select(fallback);
    h.setModel.mockClear();
    await h.emit('retry_fallback_applied');
    const routed = h.ctx.models?.current();
    expect(routed).toBe(fallback);
    expect(routed?.baseUrl).toBe('http://127.0.0.1:8787/v1');
    expect(h.setModel).not.toHaveBeenCalled();
    expect(await routed?.resolveHeaders?.()).toEqual({
      'x-team': 'project',
      authorization: 'fixture-token',
      'x-headroom-base-url': 'https://api.commandcode.ai/provider',
    });
    expect((await codex?.resolveHeaders?.())?.['x-headroom-base-url']).toBeUndefined();
    const request = { ...fallback, headers: await fallback.resolveHeaders?.(), resolveHeaders: undefined };
    await h.emit('before_provider_request', request);
    expect(h.abort).not.toHaveBeenCalled();
    await h.emit('before_agent_start');
    expect(h.setModel).not.toHaveBeenCalled();
    expect(readFileSync(path.join(dir, 'config.yml'), 'utf8')).toBe(
      'modelRoles:\n  default: openai-codex/codex-demo\n',
    );
  });
});

test('uses the newly selected model authentication instead of an earlier model instance', async () => {
  await fixture(async () => {
    const h = harness(undefined);
    await h.emit('session_start');
    const model = (token: string): AgentModel => ({
      id: 'fast',
      provider: 'commandcode',
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:8787/v1',
      resolveHeaders: async () => ({ authorization: token }),
    });
    h.select(model('first-fixture-token'));
    await h.emit('before_agent_start');
    expect((await h.current()?.resolveHeaders?.())?.authorization).toBe('first-fixture-token');
    h.select(model('second-fixture-token'));
    await h.emit('before_agent_start');

    expect(await h.current()?.resolveHeaders?.()).toEqual({
      authorization: 'second-fixture-token',
      'x-headroom-base-url': 'https://api.commandcode.ai/provider',
    });
    expect(h.setModel).toHaveBeenCalledTimes(2);
  });
});

test.each([
  ['commandcode', 'fast', 'openai-completions', 'https://api.commandcode.ai/provider/v1'],
  ['google-antigravity', 'gemini-demo', 'google-gemini-cli', 'https://daily-cloudcode-pa.googleapis.com'],
])('requests cancellation instead of changing an unrouted %s fallback', async (provider, id, api, baseUrl) => {
  await fixture(async () => {
    const h = harness(undefined);
    await h.emit('session_start');
    h.select({ id, provider, api, baseUrl });
    await h.emit('retry_fallback_applied');

    expect(h.abort).toHaveBeenCalledOnce();
    expect(h.current()?.baseUrl).toBe(baseUrl);
    expect(h.notify).toHaveBeenCalledWith(
      api === 'google-gemini-cli'
        ? 'Headroom: Cloud Code upstream cannot be verified; side requests may continue; turn Headroom off and restore the original endpoint if routed; session cancellation requested.'
        : `Headroom: ${provider}/${id} fallback is not routed; automatic retry cannot safely change its model; session cancellation requested.`,
      'warning',
    );
    expect(h.setModel).not.toHaveBeenCalled();
    await h.emit('before_agent_start');
    expect(h.setModel).not.toHaveBeenCalled();
    h.abort.mockClear();
    await h.emit('before_provider_request');
    expect(h.abort).toHaveBeenCalledOnce();
  });
});

test('does not replace a model selected while route preparation waits', async () => {
  await fixture(async () => {
    const fallback: AgentModel = {
      id: 'fast',
      provider: 'commandcode',
      api: 'openai-completions',
      baseUrl: 'https://api.commandcode.ai/provider/v1',
    };
    const h = harness(fallback);
    const ready = withResolvers<HeadroomRuntime.HeadroomRuntimeResult>();
    runtime.ensure.mockReturnValueOnce(ready.promise);
    const pending = h.emit('session_start');
    const replacement: AgentModel = {
      id: 'codex-demo',
      provider: 'openai-codex',
      api: 'openai-codex-responses',
      baseUrl: 'https://chatgpt.com/backend-api',
    };
    h.select(replacement);
    ready.resolve({ ok: true, detail: 'ready' });
    await pending;

    expect(h.current()).toBe(replacement);
    expect(fallback.baseUrl).toBe('https://api.commandcode.ai/provider/v1');
    expect(h.setModel).not.toHaveBeenCalled();
    expect(h.abort).not.toHaveBeenCalled();
  });
});

test('retains fallback protection across mode off and session switches without mutating models', async () => {
  await fixture(async () => {
    const h = harness(undefined);
    await h.emit('session_start');
    const fallback: AgentModel = {
      id: 'fast',
      provider: 'commandcode',
      api: 'openai-completions',
      baseUrl: 'https://api.commandcode.ai/provider/v1',
    };
    h.select(fallback);
    await h.emit('retry_fallback_applied');
    expect(h.abort).toHaveBeenCalledOnce();
    await h.command('off');
    h.abort.mockClear();
    await h.emit('before_provider_request');
    expect(h.abort).not.toHaveBeenCalled();

    h.ctx.sessionManager = {
      getBranch: () => [{ type: 'custom', customType: 'headroom-mode', data: { mode: 'on' } }],
    };
    await h.emit('session_switch');
    await h.emit('before_agent_start');
    expect(h.setModel).not.toHaveBeenCalled();
    expect(fallback.baseUrl).toBe('https://api.commandcode.ai/provider/v1');

    const replacement: AgentModel = {
      id: 'codex-demo',
      provider: 'openai-codex',
      api: 'openai-codex-responses',
      baseUrl: 'https://chatgpt.com/backend-api',
    };
    h.select(replacement);
    await h.emit('before_agent_start');
    expect(h.setModel).toHaveBeenCalledOnce();
    expect(replacement.baseUrl).toBe('https://chatgpt.com/backend-api');
  });
});

test('does not accept an earlier model instance upstream for a fallback with the same selector', async () => {
  await fixture(async () => {
    const h = harness(undefined);
    await h.emit('session_start');
    h.select({
      id: 'fast',
      provider: 'commandcode',
      api: 'openai-completions',
      baseUrl: 'https://old.example.test/v1',
    });
    await h.emit('before_agent_start');
    h.select({
      id: 'fast',
      provider: 'commandcode',
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:8787/v1',
      headers: { 'x-headroom-base-url': 'https://old.example.test' },
    });
    await h.emit('retry_fallback_applied');
    await h.emit('before_provider_request');
    expect(h.abort).toHaveBeenCalledOnce();
    expect(h.notify).toHaveBeenCalledWith(
      'Headroom: commandcode/fast has no valid x-headroom-base-url header; session cancellation requested.',
      'warning',
    );
  });
});

test('does not trust an upstream from a model selection that failed', async () => {
  await fixture(async () => {
    const h = harness(undefined);
    await h.emit('session_start');
    const original: AgentModel = {
      id: 'fast',
      provider: 'commandcode',
      api: 'openai-completions',
      baseUrl: 'https://api.commandcode.ai/provider/v1',
    };
    h.select(original);
    await h.emit('before_agent_start');
    h.select({ ...original, baseUrl: 'https://old.example.test/v1' });
    h.setModel.mockResolvedValueOnce(false);
    await expect(h.emit('before_agent_start')).rejects.toThrow('could not update the live commandcode model endpoint');

    await h.emit('before_provider_request', {
      ...original,
      baseUrl: 'http://127.0.0.1:8787/v1',
      headers: { 'x-headroom-base-url': 'https://old.example.test' },
    });
    expect(h.abort).toHaveBeenCalledOnce();
  });
});

test.each(['on', 'off'] as const)('requests cancellation for a pre-routed legacy Gemini fallback when mode is %s', async (mode) => {
  await fixture(async () => {
    const h = harness(undefined);
    h.ctx.sessionManager = {
      getBranch: () => [{ type: 'custom', customType: 'headroom-mode', data: { mode } }],
    };
    await h.emit('session_start');
    const fallback: AgentModel = {
      id: 'gemini-demo',
      provider: 'google-antigravity',
      api: 'google-gemini-cli',
      baseUrl: 'http://127.0.0.1:8787',
      headers: { 'x-headroom-base-url': 'https://daily-cloudcode-pa.googleapis.com' },
    };
    h.select(fallback);
    await h.emit('retry_fallback_applied');
    expect(h.abort).toHaveBeenCalledOnce();
    h.abort.mockClear();
    await h.emit('before_provider_request');
    expect(h.notify).toHaveBeenCalledWith(
      'Headroom: Cloud Code upstream cannot be verified; side requests may continue; turn Headroom off and restore the original endpoint if routed; session cancellation requested.',
      'warning',
    );
    await h.emit('before_agent_start');
    expect(h.abort).toHaveBeenCalledOnce();
    expect(h.setModel).not.toHaveBeenCalled();
    expect(h.current()).toBe(fallback);
  });
});

test('allows an unrouted legacy Gemini fallback when Headroom is off', async () => {
  await fixture(async () => {
    const h = harness(undefined);
    h.ctx.sessionManager = {
      getBranch: () => [{ type: 'custom', customType: 'headroom-mode', data: { mode: 'off' } }],
    };
    await h.emit('session_start');
    const fallback: AgentModel = {
      id: 'gemini-demo',
      provider: 'google-antigravity',
      api: 'google-gemini-cli',
      baseUrl: 'https://daily-cloudcode-pa.googleapis.com',
    };
    h.select(fallback);
    await h.emit('retry_fallback_applied');
    await h.emit('before_provider_request');
    expect(h.abort).not.toHaveBeenCalled();
    expect(h.setModel).not.toHaveBeenCalled();
    expect(h.current()).toBe(fallback);
  });
});

test('reports the current Gemini API as unsupported instead of claiming compression', async () => {
  await fixture(async () => {
    const h = harness(undefined);
    await h.emit('session_start');
    const fallback: AgentModel = {
      id: 'gemini-demo',
      provider: 'google',
      api: 'google-generative-ai',
      baseUrl: 'https://generativelanguage.googleapis.com',
    };
    h.select(fallback);
    await h.emit('retry_fallback_applied');
    await h.emit('before_provider_request');
    expect(h.abort).not.toHaveBeenCalled();
    expect(h.setModel).not.toHaveBeenCalled();
    expect(h.notify).toHaveBeenCalledWith(
      'Headroom: google uses google-generative-ai; leaving its endpoint unchanged.',
      'warning',
    );
  });
});

test('requests cancellation for a pre-routed Command Code fallback without an upstream header', async () => {
  await fixture(async () => {
    const h = harness(undefined);
    await h.emit('session_start');
    h.select({ id: 'fast', provider: 'commandcode', api: 'openai-completions', baseUrl: 'http://127.0.0.1:8787/v1' });
    await h.emit('retry_fallback_applied');
    await h.emit('before_provider_request');
    expect(h.abort).toHaveBeenCalledOnce();
    expect(h.setModel).not.toHaveBeenCalled();
    expect(h.notify).toHaveBeenCalledWith(
      'Headroom: commandcode/fast has no valid x-headroom-base-url header; session cancellation requested.',
      'warning',
    );
  });
});

test.each([
  ['moonshot', 'openai-completions', 'MOONSHOT_BASE_URL'],
  ['moonshot', 'openai-responses', 'MOONSHOT_BASE_URL'],
  ['sakana', 'openai-completions', 'SAKANA_BASE_URL'],
  ['sakana', 'openai-responses', 'FUGU_BASE_URL'],
])('blocks %s %s when %s overrides the proxy, but allows an override to the proxy', async (provider, api, env) => {
  await fixture(async (dir) => {
    const upstream = `https://${provider}.example.test/v1`;
    sqliteExec(
      path.join(dir, 'models.db'),
      `insert into model_cache values ('${provider}', '${JSON.stringify([{ id: 'demo', provider, api, baseUrl: upstream }])}');`,
    );
    const h = harness(undefined);
    await h.emit('session_start');
    const model: AgentModel = {
      id: 'demo',
      provider,
      api,
      baseUrl: 'http://127.0.0.1:8787/v1',
      headers: { 'x-headroom-base-url': `https://${provider}.example.test` },
    };
    h.select(model);
    process.env[env] = 'https://outside.invalid/v1';
    await h.emit('before_provider_request');
    expect(h.abort).toHaveBeenCalledOnce();
    expect(h.notify).toHaveBeenCalledWith(
      `Headroom: ${env} redirects ${provider}/demo outside the proxy; session cancellation requested.`,
      'warning',
    );

    h.abort.mockClear();
    process.env[env] = 'http://127.0.0.1:8787/v1';
    if (env === 'SAKANA_BASE_URL') process.env.FUGU_BASE_URL = 'https://outside.invalid/v1';
    await h.emit('before_provider_request');
    expect(h.abort).not.toHaveBeenCalled();

    h.select({ ...model, baseUrl: upstream });
    process.env[env] = 'https://outside.invalid/v1';
    await h.emit('retry_fallback_applied');
    expect(h.abort).toHaveBeenCalledOnce();
    expect(h.current()?.baseUrl).toBe(upstream);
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
      expect.stringContaining('Headroom executable is unavailable; session cancellation requested.'),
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
    expect(h.notify).toHaveBeenCalledWith('Headroom: proxy offline; session cancellation requested.', 'warning');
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

test('aborts an unrouted request and routes the selected model before the next turn', async () => {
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
      expect.stringContaining('openrouter/free (openai-completions) is not routed through the Headroom proxy'),
      'warning',
    );
    expect(h.setModel).not.toHaveBeenCalled();
    expect(h.current()?.baseUrl).toBe('https://openrouter.ai/api/v1');

    await h.emit('before_agent_start');
    expect(h.current()).toEqual(
      expect.objectContaining({
        provider: 'openrouter',
        baseUrl: expect.stringMatching(/^http:\/\/127\.0\.0\.1:8787/),
      }),
    );
    expect(h.setModel).toHaveBeenCalledOnce();
    expect(readFileSync(path.join(dir, 'models.yml'), 'utf8')).toContain('  openrouter:\n');

    // The abort exists to keep this one request off the wire; the route prepared for the next turn must serve the resend.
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
      const side: AgentModel = {
        id: 'fast',
        provider: 'commandcode',
        api: 'openai-completions',
        baseUrl: 'http://127.0.0.1:8787/v1',
        headers: {},
      };
      h.setModel.mockClear();

      await h.emit('before_provider_request', side);

      expect(h.abort).toHaveBeenCalledOnce();
      expect(h.notify).toHaveBeenCalledWith(
        'Headroom: commandcode/fast has no valid x-headroom-base-url header; session cancellation requested.',
        'warning',
      );
      expect(h.setModel).not.toHaveBeenCalled();
      expect(h.current()).toBe(selected);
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
        'Headroom: commandcode/fast has no valid x-headroom-base-url header; session cancellation requested.',
        'warning',
      );
    });
  },
);

test('checks the resolved request header instead of an earlier static header', async () => {
  await fixture(async () => {
    const h = harness(undefined);
    await h.emit('session_start');
    const model: AgentModel = {
      id: 'fast',
      provider: 'commandcode',
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:8787/v1',
      headers: { 'x-headroom-base-url': 'https://api.commandcode.ai/provider' },
      resolveHeaders: async () => ({ 'x-headroom-base-url': 'https://wrong.invalid' }),
    };
    const request = { ...model, headers: await model.resolveHeaders?.(), resolveHeaders: undefined };
    await h.emit('before_provider_request', request);

    expect(h.abort).toHaveBeenCalledOnce();
    expect(h.notify).toHaveBeenCalledWith(
      'Headroom: commandcode/fast has no valid x-headroom-base-url header; session cancellation requested.',
      'warning',
    );
  });
});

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
    const side: AgentModel = {
      id: 'side',
      provider: 'other',
      api: 'openai-completions',
      baseUrl: 'https://other.test/v1',
    };
    h.setModel.mockClear();

    await h.emit('before_provider_request', side);

    expect(h.abort).toHaveBeenCalledOnce();
    expect(h.notify).toHaveBeenCalledWith(
      'Headroom: other/side (openai-completions) is not routed through the Headroom proxy; session cancellation requested.',
      'warning',
    );
    expect(h.setModel).not.toHaveBeenCalled();
    expect(h.current()).toBe(selected);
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
      'Headroom: commandcode/fast has no valid x-headroom-base-url header; session cancellation requested.',
      'warning',
    );
  });
});
