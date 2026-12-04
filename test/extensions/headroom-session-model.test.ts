import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';

const gateway = vi.hoisted(() => ({ startCodexGateway: vi.fn() }));
vi.mock('../../extensions/shared/headroom-codex-gateway.ts', () => gateway);
import headroomExtension, { headroomInstruction } from '../../extensions/headroom/index.ts';
import comboExtension from '../../extensions/combo/index.ts';
import * as headroomRuntime from '../../extensions/shared/headroom-runtime.ts';
import { isHeadroomCompatibleApi } from '../../extensions/shared/headroom-proxy.ts';
import { getSharedComboState, resetSharedComboState, setSharedComboMode } from '../../extensions/shared/session-state.ts';
import type { AgentModel, ExtensionApi, ExtensionCtx } from '../../extensions/shared/types.ts';
import { setOmpHostPaths } from '../../extensions/shared/utils.ts';
import { fakeExecutable, withHome } from '../helpers/env.ts';

const direct: AgentModel = {
  id: 'demo', provider: 'commandcode', api: 'openai-completions', baseUrl: 'https://provider.example/v1',
};
const proxied: AgentModel = { ...direct, baseUrl: 'http://127.0.0.1:8787/v1' };
const warning = 'Headroom: an existing OMP proxy route may send prompts and credentials to the wrong upstream. Restore the original endpoint manually before continuing; requests are not blocked. Fallbacks such as commandcode may bypass Headroom.';

async function fixture(run: (dir: string) => Promise<void>): Promise<void> {
  await withHome(async (home) => {
    const dir = path.join(home, '.omp', 'agent');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'config.yml'), 'modelRoles:\n  default: commandcode/demo\n');
    writeFileSync(path.join(dir, 'models.yml'), 'providers:\n  commandcode:\n    api: openai-completions\n    baseUrl: https://provider.example/v1\n');
    vi.stubEnv('PI_CODING_AGENT_DIR', dir);
    vi.stubEnv('PI_CODING_AGENT', undefined);
    vi.stubEnv('PIG_CODING_AGENT', undefined);
    vi.stubEnv('AI_AGENT', undefined);
    vi.stubEnv('PI_CONFIG_DIR', '.omp');
    vi.stubEnv('PI_PROFILE', undefined);
    vi.stubEnv('OMP_PROFILE', undefined);
    vi.stubEnv('XDG_CONFIG_HOME', path.join(home, '.config'));
    vi.stubEnv('XDG_DATA_HOME', path.join(home, '.local', 'share'));
    vi.stubEnv('TERSIO_HEADROOM_PROXY_URL', 'http://127.0.0.1:8787/');
    setOmpHostPaths(dir);
    resetSharedComboState();
    vi.stubEnv('PI_CODEX_WEBSOCKET', undefined);
    vi.stubEnv('TERSIO_HEADROOM_BIN', fakeExecutable(path.join(dir, 'bin'), 'headroom', 'exit 0', 'exit /b 0'));
    gateway.startCodexGateway.mockReset().mockResolvedValue({ ok: false, detail: 'test Headroom child unavailable' });
    try {
      await run(dir);
    } finally {
      setOmpHostPaths(null);
      resetSharedComboState();
      vi.unstubAllEnvs();
    }
  });
}

async function harness(model: AgentModel = direct, mode: 'on' | 'off' = 'off', failRegistration = false, models: AgentModel[] = [model]) {
  const on = vi.fn<ExtensionApi['on']>();
  const registerCommand = vi.fn<NonNullable<ExtensionApi['registerCommand']>>();
  const setModel = vi.fn<NonNullable<ExtensionApi['setModel']>>(async () => true);
  const appendEntry = vi.fn<NonNullable<ExtensionApi['appendEntry']>>();
  const notify = vi.fn<(message: string, level?: string) => void>();
  const abort = vi.fn();
  type StreamConfig = { stream: (model: AgentModel, context: unknown, options: unknown) => Promise<string> };
  const providers = new Map<string, StreamConfig>();
  const registerProvider = vi.fn((id: string, config: StreamConfig) => {
    if (failRegistration) throw new Error('registerProvider failed');
    providers.set(id, config);
  });
  const unregisterProvider = vi.fn((id: string) => { providers.delete(id); });
  const ctx: ExtensionCtx & { abort: () => void } = {
    model, models: { current: () => model, list: () => models } as ExtensionCtx['models'], ui: { notify }, abort,
    sessionManager: { getBranch: () => [{ type: 'custom', customType: 'headroom-mode', data: { mode } }] },
  };
  const codexStream = vi.fn(async (target: Record<string, unknown>, _context: unknown, options: unknown) =>
    (await (options as { fetch: typeof fetch }).fetch(`${target.baseUrl}/codex/responses`, { method: 'POST' })).text());
  const responsesStream = vi.fn(async (target: Record<string, unknown>, _context: unknown, options: unknown) =>
    (await (options as { fetch: typeof fetch }).fetch(`${target.baseUrl}/responses`, { method: 'POST' })).text());
  const chatStream = async (target: Record<string, unknown>, _context: unknown, options: unknown) =>
    (await (options as { fetch: typeof fetch }).fetch(`${target.baseUrl}/chat/completions`, { method: 'POST' })).text();
  // The native OpenRouter adapter, including its generation lookup after an empty terminal stop.
  const openRouterStream = vi.fn(async (target: Record<string, unknown>, _context: unknown, options: unknown) => {
    const request = (options as { fetch: typeof fetch }).fetch;
    await request(`${target.baseUrl}/responses`, { method: 'POST' });
    await request(`${target.baseUrl}/generation?id=gen-1`, { method: 'GET' });
    return 'openrouter-ok';
  });
  await headroomExtension(
    { hostId: 'omp', on, setModel, appendEntry, registerCommand, registerProvider, unregisterProvider } as ExtensionApi,
    {
      codexStream,
      streams: { 'openai-completions': chatStream, 'openai-responses': responsesStream, openrouter: openRouterStream },
    },
  );
  return {
    setModel, appendEntry, notify, abort, ctx, providers, unregisterProvider, codexStream, responsesStream,
    openRouterStream,
    command: (arg: string) => registerCommand.mock.calls.find(([name]) => name === 'headroom')![1].handler(arg, ctx),
    emit: (event: string, requestModel?: AgentModel) => on.mock.calls.find(([name]) => name === event)![1](
      { systemPrompt: ['base'] }, requestModel ? { ...ctx, model: requestModel, models: { current: () => requestModel } } : ctx,
    ),
  };
}

test('reports an unavailable OMP session gateway without persisting, routing models, or registering MCP', async () => {
  await fixture(async (dir) => {
    const before = readFileSync(path.join(dir, 'models.yml'), 'utf8');
    const h = await harness();
    await h.command('on');
    expect(h.notify).toHaveBeenCalledWith(expect.stringContaining('Headroom OMP gateway unavailable'), 'warning');
    expect(h.notify).toHaveBeenCalledWith(expect.stringContaining('commandcode'), 'warning');
    expect(h.appendEntry).not.toHaveBeenCalled();
    expect(h.setModel).not.toHaveBeenCalled();
    expect(getSharedComboState().headroom).toBe('off');
    expect(readFileSync(path.join(dir, 'models.yml'), 'utf8')).toBe(before);
    expect(existsSync(path.join(process.env.TERSIO_HOME!, 'settings.json'))).toBe(false);
    expect(existsSync(path.join(dir, 'mcp.json'))).toBe(false);
  });
});

test('a persisted OMP on mode starts the session gateway without rewriting models.yml or claiming full coverage', async () => {
  await fixture(async (dir) => {
    const fetch = vi.fn().mockResolvedValue(new Response('ok'));
    gateway.startCodexGateway.mockResolvedValue({
      ok: true,
      detail: 'gateway started',
      gateway: { baseUrl: 'http://127.0.0.1:4567', childPid: 42, close: vi.fn(), fetch },
    });
    const before = readFileSync(path.join(dir, 'models.yml'), 'utf8');
    const h = await harness(direct, 'on');
    await h.emit('session_start');
    expect(gateway.startCodexGateway).toHaveBeenCalledWith(expect.objectContaining({ port: 8787 }));
    const result = await h.providers.get('commandcode')!.stream(direct, {}, {});
    expect(result).toBe('ok');
    expect(fetch).toHaveBeenCalledWith('https://provider.example/v1/chat/completions', expect.anything(), direct.baseUrl, 'openai-completions');
    expect(JSON.stringify(await h.emit('before_agent_start'))).toContain('unsupported providers bypass it');
    expect(h.setModel).not.toHaveBeenCalled();
    expect(h.appendEntry).not.toHaveBeenCalled();
    expect(h.abort).not.toHaveBeenCalled();
    expect(readFileSync(path.join(dir, 'models.yml'), 'utf8')).toBe(before);
    expect(readFileSync(path.join(dir, 'config.yml'), 'utf8')).toBe('modelRoles:\n  default: commandcode/demo\n');
  });
});

test('repeated session starts reuse one session gateway and close it once', async () => {
  await fixture(async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('ok'));
    const close = vi.fn();
    gateway.startCodexGateway.mockResolvedValue({
      ok: true, detail: 'gateway started',
      gateway: { childPid: 42, close, fetch },
    });
    const h = await harness(direct, 'on');
    await h.emit('session_start');
    await h.emit('session_start');
    expect(h.providers.size).toBeGreaterThan(0);
    await h.emit('session_shutdown');
    expect(h.providers.size).toBe(0);
    expect(gateway.startCodexGateway).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });
});

test('Responses websocket opt-in is narrowed to HTTP without changing caller options or the model', async () => {
  await fixture(async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('ok'));
    gateway.startCodexGateway.mockResolvedValue({
      ok: true, detail: 'gateway started',
      gateway: { childPid: 42, close: vi.fn(), fetch },
    });
    const model = { ...direct, api: 'openai-responses', preferWebsockets: true };
    const options = { preferWebsockets: true, sessionId: 'kept' };
    const h = await harness(model, 'on');
    await h.emit('session_start');
    expect(await h.providers.get(model.provider)!.stream(model, {}, options)).toBe('ok');
    expect(h.responsesStream).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: model.baseUrl, preferWebsockets: false }),
      {},
      expect.objectContaining({ preferWebsockets: false, sessionId: 'kept', fetch: expect.any(Function) }),
    );
    expect(fetch).toHaveBeenCalledWith(`${model.baseUrl}/responses`, expect.anything(), model.baseUrl, 'openai-responses');
    expect(model.preferWebsockets).toBe(true);
    expect(options.preferWebsockets).toBe(true);
  });
});

test('the native openrouter API keeps Responses and its generation lookup on the private transport', async () => {
  await fixture(async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('ok'));
    gateway.startCodexGateway.mockResolvedValue({
      ok: true, detail: 'gateway started',
      gateway: { childPid: 42, close: vi.fn(), fetch },
    });
    const model = {
      ...direct, provider: 'openrouter', api: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', preferWebsockets: true,
    };
    const options = { preferWebsockets: true, sessionId: 'kept' };
    const h = await harness(model, 'on');
    await h.emit('session_start');
    expect(await h.providers.get('openrouter')!.stream(model, {}, options)).toBe('openrouter-ok');
    expect(h.openRouterStream).toHaveBeenCalledWith(
      expect.objectContaining({ api: 'openrouter', baseUrl: model.baseUrl, preferWebsockets: false }),
      {},
      expect.objectContaining({ preferWebsockets: false, sessionId: 'kept', fetch: expect.any(Function) }),
    );
    expect(fetch).toHaveBeenNthCalledWith(1, `${model.baseUrl}/responses`, expect.anything(), model.baseUrl, 'openrouter');
    expect(fetch).toHaveBeenNthCalledWith(2, `${model.baseUrl}/generation?id=gen-1`, { method: 'GET' }, model.baseUrl, 'openrouter');
    expect(model.preferWebsockets).toBe(true);
    expect(options.preferWebsockets).toBe(true);
  });
});

test.each(['typesafe', 'openrouter-decisions', 'openai-decisions', 'google-decisions', 'workers-ai-systemone'])(
  'a native %s judge does not disable its provider’s chat transport',
  async (api) => {
    await fixture(async () => {
      const fetch = vi.fn().mockResolvedValue(new Response('ok'));
      gateway.startCodexGateway.mockResolvedValue({
        ok: true, detail: 'gateway started',
        gateway: { childPid: 42, close: vi.fn(), fetch },
      });
      const judge = { ...direct, id: 'judge', api };
      const h = await harness(direct, 'on', false, [direct, judge]);
      await h.emit('session_start');
      expect(await h.providers.get(direct.provider)!.stream(direct, {}, {})).toBe('ok');
      expect(fetch).toHaveBeenCalledWith(
        `${direct.baseUrl}/chat/completions`, expect.anything(), direct.baseUrl, 'openai-completions',
      );
      expect(JSON.stringify(await h.emit('before_agent_start'))).toContain('Native judgment requests bypass Headroom');
    });
  },
);

test('a provider with an unsupported API keeps its normal transport and reports the bypass', async () => {
  await fixture(async () => {
    gateway.startCodexGateway.mockResolvedValue({
      ok: true, detail: 'gateway started',
      gateway: { baseUrl: 'http://127.0.0.1:4567', childPid: 42, close: vi.fn() },
    });
    const imageModel = { ...direct, id: 'image', api: 'openai-images' };
    const h = await harness(direct, 'on', false, [direct, imageModel]);
    await h.emit('session_start');
    expect(h.providers.has('commandcode')).toBe(false);
    await h.emit('before_provider_request');
    expect(h.notify).toHaveBeenCalledWith(expect.stringContaining('bypasses Headroom'), 'warning');
  });
});

test('the configured OMP default starts the Codex gateway only when the session starts', async () => {
  await fixture(async () => {
    const file = path.join(process.env.TERSIO_HOME!, 'settings.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ hosts: { omp: { headroomDefault: 'on' } } }));
    const fetch = vi.fn().mockResolvedValue(new Response('ok'));
    gateway.startCodexGateway.mockResolvedValue({
      ok: true,
      detail: 'gateway started',
      gateway: { baseUrl: 'http://127.0.0.1:4568', childPid: 43, close: vi.fn(), fetch },
    });
    const h = await harness(direct, 'on');
    expect(gateway.startCodexGateway).not.toHaveBeenCalled();
    expect(h.providers.size).toBe(0);
    await h.emit('session_start');
    expect(gateway.startCodexGateway).toHaveBeenCalledTimes(1);
    const config = h.providers.get('openai-codex')!;
    const model = { ...direct, provider: 'openai-codex', api: 'openai-codex-responses', preferWebsockets: true };
    const options = { preferWebsockets: true, sessionId: 'original' };
    const result = await config.stream(model, {}, options);
    expect(h.codexStream).toHaveBeenCalledWith(
      expect.objectContaining({ preferWebsockets: false, baseUrl: 'http://headroom.invalid/v1' }),
      {},
      expect.objectContaining({ preferWebsockets: false, sessionId: 'original', fetch: expect.any(Function) }),
    );
    expect(model.preferWebsockets).toBe(true);
    expect(options.preferWebsockets).toBe(true);
    expect(result).toBe('ok');
    expect(fetch).toHaveBeenCalledWith('http://headroom.invalid/v1/codex/responses', expect.anything(), undefined, undefined);
    expect(JSON.stringify(await h.emit('before_agent_start'))).toContain('unsupported providers bypass it');
  });
});

test('an OMP provider install failure is an explicit error and keeps the mode off', async () => {
  await fixture(async () => {
    gateway.startCodexGateway.mockResolvedValue({
      ok: true,
      detail: 'gateway started',
      gateway: { baseUrl: 'http://127.0.0.1:4570', childPid: 45, close: vi.fn() },
    });
    const h = await harness(direct, 'off', true);
    await h.command('on');
    expect(h.notify).toHaveBeenCalledWith(expect.stringContaining('registerProvider failed'), 'warning');
    expect(h.appendEntry).not.toHaveBeenCalled();
    expect(getSharedComboState().headroom).toBe('off');
    expect(process.env.PI_CODEX_WEBSOCKET).toBeUndefined();
  });
});

test('the OMP gateway disables Codex websocket prewarm before session creation and restores it on off', async () => {
  await fixture(async () => {
    const file = path.join(process.env.TERSIO_HOME!, 'settings.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ hosts: { omp: { headroomDefault: 'on' } } }));
    gateway.startCodexGateway.mockResolvedValue({
      ok: true,
      detail: 'gateway started',
      gateway: { baseUrl: 'http://127.0.0.1:4572', childPid: 47, close: vi.fn() },
    });
    vi.stubEnv('PI_CODEX_WEBSOCKET', '1');
    const h = await harness();
    expect(process.env.PI_CODEX_WEBSOCKET).toBe('0');
    await h.command('off');
    expect(process.env.PI_CODEX_WEBSOCKET).toBe('1');
  });
});

test('turning OMP off unregisters the provider but leaves the child for in-flight requests', async () => {
  await fixture(async () => {
    const close = vi.fn();
    const file = path.join(process.env.TERSIO_HOME!, 'settings.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ hosts: { omp: { headroomDefault: 'on' } } }));
    gateway.startCodexGateway.mockResolvedValue({
      ok: true,
      detail: 'gateway started',
      gateway: { baseUrl: 'http://127.0.0.1:4571', childPid: 46, close },
    });
    const h = await harness(direct, 'on');
    await h.emit('session_start');
    await h.command('off');
    expect(h.unregisterProvider).toHaveBeenCalledWith('openai-codex');
    expect(close).not.toHaveBeenCalled();
    expect(getSharedComboState().headroom).toBe('off');
  });
});

test('shared mode updates cannot mark OMP Headroom on before its gateway answers', async () => {
  await fixture(async () => {
    await harness();
    setSharedComboMode('headroom', 'on');
    await vi.waitFor(() => expect(gateway.startCodexGateway).toHaveBeenCalled());
    await vi.waitFor(() => expect(getSharedComboState().headroom).toBe('off'));
  });
});

test.each(['on', 'off'] as const)('warns about an existing fallback route without claiming it was blocked, mode %s', async (mode) => {
  await fixture(async (dir) => {
    const models = 'providers:\n  commandcode:\n    # tersio-headroom-upstream: https://provider.example/v1\n    baseUrl: http://127.0.0.1:8787/v1\n';
    writeFileSync(path.join(dir, 'models.yml'), models);
    const h = await harness(direct, mode);
    await h.emit('session_start');
    await h.emit('before_provider_request', proxied);
    expect(h.notify).toHaveBeenCalledWith(warning, 'warning');
    expect(h.abort).not.toHaveBeenCalled();
    expect(h.setModel).not.toHaveBeenCalled();
    expect(readFileSync(path.join(dir, 'models.yml'), 'utf8')).toBe(models);
  });
});

test.each(['session_start', 'before_provider_request'])(
  'a non-OMP %s never starts a proxy while an OMP fallback is routed',
  async (event) => {
    await fixture(async (dir) => {
      vi.stubEnv('TERSIO_HEADROOM_BIN', fakeExecutable(path.join(dir, 'bin'), 'headroom', 'exit 0', 'exit /b 0'));
      writeFileSync(path.join(dir, 'models.yml'), 'providers:\n  fallback:\n    baseUrl: http://127.0.0.1:8787/v1\n');
      const ensure = vi.spyOn(headroomRuntime, 'ensureHeadroomRuntime')
        .mockResolvedValue({ ok: true, detail: 'started' });
      const live = vi.spyOn(headroomRuntime, 'liveHeadroomUpstreams').mockReturnValue(null);
      const stderr = vi.spyOn(console, 'error').mockImplementation(() => { });
      try {
        const on = vi.fn<ExtensionApi['on']>();
        await headroomExtension({ hostId: 'pi', on });
        const ctx: ExtensionCtx = { model: proxied, models: { current: () => proxied } };
        await on.mock.calls.find(([name]) => name === event)![1]({}, ctx);
        expect(ensure).not.toHaveBeenCalled();
        expect(stderr).toHaveBeenCalledWith(expect.stringContaining('existing OMP routes'));
      } finally {
        ensure.mockRestore();
        live.mockRestore();
        stderr.mockRestore();
      }
    });
  },
);

test('headless OMP sessions receive the existing-route warning on stderr', async () => {
  await fixture(async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => { });
    try {
      const on = vi.fn<ExtensionApi['on']>();
      await headroomExtension({ hostId: 'omp', on });
      await on.mock.calls.find(([name]) => name === 'before_provider_request')![1]({}, { model: proxied });
      expect(stderr).toHaveBeenCalledWith(warning);
    } finally {
      stderr.mockRestore();
    }
  });
});

test('only known chat dialects are compatible with Headroom', () => {
  expect(isHeadroomCompatibleApi('openai-completions')).toBe(true);
  expect(isHeadroomCompatibleApi('anthropic-messages')).toBe(true);
  expect(isHeadroomCompatibleApi('openai-decisions')).toBe(false);
  expect(isHeadroomCompatibleApi('openai-images')).toBe(false);
  expect(isHeadroomCompatibleApi('azure-openai-responses')).toBe(false);
  expect(isHeadroomCompatibleApi('google-gemini-cli')).toBe(false);
});

test('retrieval instructions retain a fallback when MCP is unavailable', () => {
  expect(headroomInstruction()).toContain('If that tool is not available, re-run the source command or re-read the file.');
});

test.each([
  ['absent', undefined],
  ['on', 'on'],
  ['inherit', 'inherit'],
] as const)('unrelated OMP modes preserve the %s Headroom override; explicit off remains scoped', async (_name, value) => {
  await fixture(async () => {
    const file = path.join(process.env.TERSIO_HOME!, 'settings.json');
    mkdirSync(path.dirname(file), { recursive: true });
    const omp = value === undefined ? {} : { headroomDefault: value };
    writeFileSync(file, JSON.stringify({ headroomDefault: 'on', hosts: { omp, pi: { headroomDefault: 'on' } } }));
    gateway.startCodexGateway.mockResolvedValue({
      ok: true,
      detail: 'gateway started',
      gateway: { baseUrl: 'http://127.0.0.1:4569', childPid: 44, close: vi.fn() },
    });
    const h = await harness();
    const on = vi.fn<ExtensionApi['on']>();
    const registerCommand = vi.fn<NonNullable<ExtensionApi['registerCommand']>>();
    comboExtension({ hostId: 'omp', on, registerCommand, appendEntry: vi.fn() });
    for (const [name, arg] of [['combo', 'lite'], ['ponytail', 'full']] as const) {
      await registerCommand.mock.calls.find(([key]) => key === name)![1].handler(arg, h.ctx);
    }
    const unchanged = JSON.parse(readFileSync(file, 'utf8')) as {
      headroomDefault: string;
      hosts: { omp: Record<string, unknown>; pi: { headroomDefault: string } };
    };
    expect(unchanged.headroomDefault).toBe('on');
    expect(unchanged.hosts.pi.headroomDefault).toBe('on');
    expect(Object.hasOwn(unchanged.hosts.omp, 'headroomDefault')).toBe(value !== undefined);
    if (value !== undefined) expect(unchanged.hosts.omp.headroomDefault).toBe(value);

    await h.command('off');
    const disabled = JSON.parse(readFileSync(file, 'utf8')) as typeof unchanged;
    expect(disabled.headroomDefault).toBe('on');
    expect(disabled.hosts.pi.headroomDefault).toBe('on');
    expect(disabled.hosts.omp.headroomDefault).toBe('off');
  });
});
