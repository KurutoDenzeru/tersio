import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';

// The mock must carry the real signature, so a changed gateway shape fails here.
import type { SessionGateway, startSessionGateway } from '../../extensions/shared/headroom-session-gateway.ts';
import headroomExtension, { headroomInstruction } from '../../extensions/headroom/index.ts';
import comboExtension from '../../extensions/combo/index.ts';
import * as headroomRuntime from '../../extensions/shared/headroom-runtime.ts';
import { resetSessionGatewayPool } from '../../extensions/shared/headroom-gateway-pool.ts';
import { isHeadroomCompatibleApi } from '../../extensions/shared/headroom-proxy.ts';
import {
  getSharedComboState,
  resetSharedComboState,
  setSharedComboMode,
} from '../../extensions/shared/session-state.ts';
import type { AgentModel, ExtensionApi, ExtensionCtx } from '../../extensions/shared/types.ts';
import { setOmpHostPaths } from '../../extensions/shared/utils.ts';
import { fakeExecutable, withHome } from '../helpers/env.ts';

const gateway = vi.hoisted(() => ({ startSessionGateway: vi.fn<typeof startSessionGateway>() }));
vi.mock('../../extensions/shared/headroom-session-gateway.ts', () => gateway);

const direct: AgentModel = {
  id: 'demo',
  provider: 'commandcode',
  api: 'openai-completions',
  baseUrl: 'https://provider.example/v1',
};
const proxied: AgentModel = { ...direct, baseUrl: 'http://127.0.0.1:8787/v1' };
const warning =
  'Headroom: an existing OMP proxy route may send prompts and credentials to the wrong upstream. Restore the original endpoint manually before continuing; requests are not blocked. Fallbacks such as commandcode may bypass Headroom.';

async function fixture(run: (dir: string) => Promise<void>): Promise<void> {
  await withHome(async (home) => {
    const dir = path.join(home, '.omp', 'agent');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'config.yml'), 'modelRoles:\n  default: commandcode/demo\n');
    writeFileSync(
      path.join(dir, 'models.yml'),
      'providers:\n  commandcode:\n    api: openai-completions\n    baseUrl: https://provider.example/v1\n',
    );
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
    gateway.startSessionGateway.mockReset().mockResolvedValue({ ok: false, detail: 'test Headroom child unavailable' });
    resetSessionGatewayPool();
    try {
      await run(dir);
    } finally {
      resetSessionGatewayPool();
      setOmpHostPaths(null);
      resetSharedComboState();
      vi.unstubAllEnvs();
    }
  });
}

async function harness(model: AgentModel = direct, mode: 'on' | 'off' = 'off') {
  const on = vi.fn<ExtensionApi['on']>();
  const registerCommand = vi.fn<NonNullable<ExtensionApi['registerCommand']>>();
  const setModel = vi.fn<NonNullable<ExtensionApi['setModel']>>(async () => true);
  const appendEntry = vi.fn<NonNullable<ExtensionApi['appendEntry']>>();
  const notify = vi.fn<(message: string, level?: string) => void>();
  const abort = vi.fn<() => void>();
  type StreamConfig = { stream: (model: AgentModel, context: unknown, options: unknown) => Promise<string> };
  const providers = new Map<string, StreamConfig>();
  const registerProvider = vi.fn<(id: string, config: StreamConfig) => void>((id, config) => {
    providers.set(id, config);
  });
  const unregisterProvider = vi.fn<(id: string) => void>((id) => {
    providers.delete(id);
  });
  const ctx: ExtensionCtx & { abort: () => void } = {
    model,
    models: { current: () => model, list: () => [model] } as ExtensionCtx['models'],
    ui: { notify },
    abort,
    sessionManager: { getBranch: () => [{ type: 'custom', customType: 'headroom-mode', data: { mode } }] },
  };
  // The native OpenRouter adapter retains its own transport and generation lookup.
  await headroomExtension({
    hostId: 'omp',
    on,
    setModel,
    appendEntry,
    registerCommand,
    registerProvider,
    unregisterProvider,
  } as ExtensionApi);
  return {
    setModel,
    appendEntry,
    notify,
    abort,
    ctx,
    providers,
    registerProvider,
    unregisterProvider,
    command: (arg: string) => registerCommand.mock.calls.find(([name]) => name === 'headroom')![1].handler(arg, ctx),
    emit: (event: string, requestModel?: AgentModel) =>
      on.mock.calls.find(([name]) => name === event)![1](
        { systemPrompt: ['base'] },
        requestModel ? { ...ctx, model: requestModel, models: { current: () => requestModel } } : ctx,
      ),
    emitPayload: (payload: unknown, requestModel: AgentModel = model) =>
      on.mock.calls.find(([name]) => name === 'before_provider_request')![1](
        { payload },
        { ...ctx, model: requestModel },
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

test('a persisted OMP on mode starts compression without replacing providers or rewriting models.yml', async () => {
  await fixture(async (dir) => {
    const compress = vi.fn<SessionGateway['compress']>(async (payload) => ({ ...payload, compressed: true }));
    gateway.startSessionGateway.mockResolvedValue({
      ok: true,
      detail: 'gateway started',
      gateway: { childPid: 42, close: vi.fn<SessionGateway['close']>(), compress },
    });
    const before = readFileSync(path.join(dir, 'models.yml'), 'utf8');
    const h = await harness(direct, 'on');
    const original = { stream: vi.fn<() => Promise<string>>(async () => 'original') };
    h.providers.set('commandcode', original);
    await h.emit('session_start');
    expect(gateway.startSessionGateway).toHaveBeenCalledWith(expect.objectContaining({ dashboardPort: 8790 }));
    const payload = { model: direct.id, messages: [{ role: 'user', content: 'hello' }] };
    expect(await h.emitPayload(payload)).toEqual({ ...payload, compressed: true });
    expect(compress).toHaveBeenCalledWith(payload, direct.id, undefined, undefined);
    expect(h.providers.get('commandcode')).toBe(original);
    expect(h.registerProvider).not.toHaveBeenCalled();
    expect(h.unregisterProvider).not.toHaveBeenCalled();
    expect(JSON.stringify(await h.emit('before_agent_start'))).toContain('do not emit payload events bypass');
    expect(h.setModel).not.toHaveBeenCalled();
    expect(h.appendEntry).not.toHaveBeenCalled();
    expect(h.abort).not.toHaveBeenCalled();
    expect(readFileSync(path.join(dir, 'models.yml'), 'utf8')).toBe(before);
    expect(readFileSync(path.join(dir, 'config.yml'), 'utf8')).toBe('modelRoles:\n  default: commandcode/demo\n');
    await h.emit('session_shutdown');
    expect(h.providers.get('commandcode')).toBe(original);
  });
});

test('repeated session starts reuse one session gateway and close it once', async () => {
  await fixture(async () => {
    const close = vi.fn<SessionGateway['close']>();
    gateway.startSessionGateway.mockResolvedValue({
      ok: true,
      detail: 'gateway started',
      gateway: { childPid: 42, close, compress: vi.fn<SessionGateway['compress']>() },
    });
    const h = await harness(direct, 'on');
    await h.emit('session_start');
    await h.emit('session_start');
    await h.emit('session_shutdown');
    expect(gateway.startSessionGateway).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(h.registerProvider).not.toHaveBeenCalled();
    expect(h.unregisterProvider).not.toHaveBeenCalled();
  });
});

test('sessions in one process share a single gateway, and the last one out closes it', async () => {
  await fixture(async () => {
    const close = vi.fn<SessionGateway['close']>();
    gateway.startSessionGateway.mockResolvedValue({
      ok: true,
      detail: 'gateway started',
      gateway: { childPid: 42, close, compress: vi.fn<SessionGateway['compress']>() },
    });
    // The parent session and a subagent each load the extension in the same OMP process.
    const parent = await harness(direct, 'on');
    const subagent = await harness(direct, 'on');
    await parent.emit('session_start');
    await subagent.emit('session_start');
    expect(gateway.startSessionGateway).toHaveBeenCalledTimes(1);
    await subagent.emit('session_shutdown');
    expect(close).not.toHaveBeenCalled();
    await parent.emit('session_shutdown');
    expect(close).toHaveBeenCalledTimes(1);
  });
});

test('a dead pooled gateway is replaced instead of shared', async () => {
  await fixture(async () => {
    let alive = true;
    const first = vi.fn<SessionGateway['close']>().mockResolvedValue(undefined);
    const second = vi.fn<SessionGateway['close']>().mockResolvedValue(undefined);
    gateway.startSessionGateway
      .mockResolvedValueOnce({
        ok: true,
        detail: 'first',
        gateway: { childPid: 1, close: first, alive: () => alive, compress: vi.fn<SessionGateway['compress']>() },
      })
      .mockResolvedValueOnce({
        ok: true,
        detail: 'second',
        gateway: { childPid: 2, close: second, compress: vi.fn<SessionGateway['compress']>() },
      });
    const parent = await harness(direct, 'on');
    await parent.emit('session_start');
    alive = false;
    const subagent = await harness(direct, 'on');
    await subagent.emit('session_start');
    expect(gateway.startSessionGateway).toHaveBeenCalledTimes(2);
    expect(first).toHaveBeenCalledTimes(1);
  });
});

test.each([
  ['openai-completions', { model: 'demo', messages: [{ role: 'user', content: 'hello' }] }],
  ['openai-responses', { model: 'demo', input: [{ role: 'user', content: 'hello' }] }],
  ['openai-codex-responses', { model: 'demo', input: [{ role: 'user', content: 'hello' }] }],
  ['anthropic-messages', { model: 'demo', messages: [{ role: 'user', content: 'hello' }] }],
  ['google-generative-ai', { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }],
  ['openrouter', { model: 'demo', messages: [{ role: 'user', content: 'hello' }] }],
] as const)('compresses %s payloads without changing provider transport', async (api, payload) => {
  await fixture(async () => {
    const compressed = { ...payload, compressed: true };
    const compress = vi.fn<SessionGateway['compress']>().mockResolvedValue(compressed);
    gateway.startSessionGateway.mockResolvedValue({
      ok: true,
      detail: 'started',
      gateway: { childPid: 42, close: vi.fn<SessionGateway['close']>(), compress },
    });
    const model = { ...direct, api };
    const h = await harness(model, 'on');
    await h.emit('session_start');
    expect(await h.emitPayload(payload)).toEqual(compressed);
    expect(compress).toHaveBeenCalledWith(payload, model.id, undefined, undefined);
    expect(h.registerProvider).not.toHaveBeenCalled();
  });
});

test('compression keeps a stable cache key per session and provider', async () => {
  await fixture(async () => {
    const compress = vi.fn<SessionGateway['compress']>(async (payload) => payload);
    gateway.startSessionGateway.mockResolvedValue({
      ok: true,
      detail: 'started',
      gateway: { childPid: 42, close: vi.fn<SessionGateway['close']>(), compress },
    });
    const h = await harness(direct, 'on');
    h.ctx.sessionManager!.getSessionId = () => 'session-a';
    await h.emit('session_start');
    const payload = { messages: [] };
    await h.emitPayload(payload);
    await h.emitPayload(payload);
    await h.emitPayload(payload, { ...direct, provider: 'another' });
    const first = compress.mock.calls[0][3];
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(compress.mock.calls[1][3]).toBe(first);
    expect(compress.mock.calls[2][3]).not.toBe(first);
  });
});

test('unsupported and native judgment payloads bypass compression', async () => {
  await fixture(async () => {
    const compress = vi.fn<SessionGateway['compress']>();
    gateway.startSessionGateway.mockResolvedValue({
      ok: true,
      detail: 'started',
      gateway: { childPid: 42, close: vi.fn<SessionGateway['close']>(), compress },
    });
    const h = await harness(direct, 'on');
    await h.emit('session_start');
    expect(await h.emitPayload({ messages: [] }, { ...direct, api: 'openai-images' })).toBeUndefined();
    expect(await h.emitPayload({ messages: [] }, { ...direct, api: 'typesafe' })).toBeUndefined();
    expect(compress).not.toHaveBeenCalled();
    expect(h.notify).toHaveBeenCalledWith(expect.stringContaining('bypasses compression'), 'warning');
  });
});

test('compression errors leave the original provider request untouched and warn', async () => {
  await fixture(async () => {
    const compress = vi.fn<SessionGateway['compress']>().mockRejectedValue(new Error('unavailable'));
    gateway.startSessionGateway.mockResolvedValue({
      ok: true,
      detail: 'started',
      gateway: { childPid: 42, close: vi.fn<SessionGateway['close']>(), compress },
    });
    const h = await harness(direct, 'on');
    await h.emit('session_start');
    const payload = { messages: [{ role: 'user', content: 'hello' }] };
    expect(await h.emitPayload(payload)).toBeUndefined();
    expect(payload.messages[0].content).toBe('hello');
    expect(h.notify).toHaveBeenCalledWith(expect.stringContaining('continues uncompressed'), 'warning');
  });
});

test('the configured OMP default starts the gateway only when the session starts', async () => {
  await fixture(async () => {
    const file = path.join(process.env.TERSIO_HOME!, 'settings.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ hosts: { omp: { headroomDefault: 'on' } } }));
    gateway.startSessionGateway.mockResolvedValue({
      ok: true,
      detail: 'started',
      gateway: { childPid: 42, close: vi.fn<SessionGateway['close']>(), compress: vi.fn<SessionGateway['compress']>() },
    });
    const h = await harness(direct, 'on');
    expect(gateway.startSessionGateway).not.toHaveBeenCalled();
    await h.emit('session_start');
    expect(gateway.startSessionGateway).toHaveBeenCalledTimes(1);
    expect(h.registerProvider).not.toHaveBeenCalled();
  });
});

test('the OMP gateway disables Codex websocket prewarm before session creation and restores it on off', async () => {
  await fixture(async () => {
    const file = path.join(process.env.TERSIO_HOME!, 'settings.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ hosts: { omp: { headroomDefault: 'on' } } }));
    gateway.startSessionGateway.mockResolvedValue({
      ok: true,
      detail: 'gateway started',
      gateway: { childPid: 47, compress: vi.fn<SessionGateway['compress']>(), close: vi.fn<SessionGateway['close']>() },
    });
    vi.stubEnv('PI_CODEX_WEBSOCKET', '1');
    const h = await harness();
    expect(process.env.PI_CODEX_WEBSOCKET).toBe('0');
    await h.command('off');
    expect(process.env.PI_CODEX_WEBSOCKET).toBe('1');
  });
});

test('a sibling session shutting down leaves the Codex websocket guard to the one still running', async () => {
  await fixture(async () => {
    const file = path.join(process.env.TERSIO_HOME!, 'settings.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ hosts: { omp: { headroomDefault: 'on' } } }));
    gateway.startSessionGateway.mockResolvedValue({
      ok: true,
      detail: 'gateway started',
      gateway: { childPid: 48, compress: vi.fn<SessionGateway['compress']>(), close: vi.fn<SessionGateway['close']>() },
    });
    vi.stubEnv('PI_CODEX_WEBSOCKET', '1');
    const subagent = await harness();
    const parent = await harness();
    expect(process.env.PI_CODEX_WEBSOCKET).toBe('0');
    await subagent.emit('session_shutdown');
    // The parent still compresses: a subagent leaving must not hand the websocket back.
    expect(process.env.PI_CODEX_WEBSOCKET).toBe('0');
    await parent.emit('session_shutdown');
    expect(process.env.PI_CODEX_WEBSOCKET).toBe('1');
  });
});

test('turning OMP off closes the dashboard but leaves the child for in-flight requests', async () => {
  await fixture(async () => {
    const close = vi.fn<SessionGateway['close']>();
    const closeDashboard = vi.fn<() => Promise<void>>(async () => { });
    const file = path.join(process.env.TERSIO_HOME!, 'settings.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ hosts: { omp: { headroomDefault: 'on' } } }));
    gateway.startSessionGateway.mockResolvedValue({
      ok: true,
      detail: 'gateway started',
      gateway: { childPid: 46, compress: vi.fn<SessionGateway['compress']>(), close, closeDashboard },
    });
    const h = await harness(direct, 'on');
    await h.emit('session_start');
    await h.command('off');
    expect(closeDashboard).toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(getSharedComboState().headroom).toBe('off');
  });
});

test('shared mode updates cannot mark OMP Headroom on before its gateway answers', async () => {
  await fixture(async () => {
    await harness();
    setSharedComboMode('headroom', 'on');
    await vi.waitFor(() => expect(gateway.startSessionGateway).toHaveBeenCalled());
    await vi.waitFor(() => expect(getSharedComboState().headroom).toBe('off'));
  });
});

test('session shutdown closes the gateway child once', async () => {
  await fixture(async () => {
    const close = vi.fn<SessionGateway['close']>();
    gateway.startSessionGateway.mockResolvedValue({
      ok: true,
      detail: 'started',
      gateway: { childPid: 46, close, compress: vi.fn<SessionGateway['compress']>() },
    });
    const h = await harness(direct, 'on');
    await h.emit('session_start');
    await h.emit('session_shutdown');
    expect(close).toHaveBeenCalledTimes(1);
  });
});

test.each(['on', 'off'] as const)(
  'warns about an existing fallback route without claiming it was blocked, mode %s',
  async (mode) => {
    await fixture(async (dir) => {
      const models =
        'providers:\n  commandcode:\n    # tersio-headroom-upstream: https://provider.example/v1\n    baseUrl: http://127.0.0.1:8787/v1\n';
      writeFileSync(path.join(dir, 'models.yml'), models);
      const h = await harness(direct, mode);
      await h.emit('session_start');
      await h.emit('before_provider_request', proxied);
      expect(h.notify).toHaveBeenCalledWith(warning, 'warning');
      expect(h.abort).not.toHaveBeenCalled();
      expect(h.setModel).not.toHaveBeenCalled();
      expect(readFileSync(path.join(dir, 'models.yml'), 'utf8')).toBe(models);
    });
  },
);

test('an existing OMP route prevents the session gateway from binding its port', async () => {
  await fixture(async (dir) => {
    writeFileSync(path.join(dir, 'models.yml'), 'providers:\n  fallback:\n    baseUrl: http://127.0.0.1:8787/v1\n');
    const h = await harness(direct, 'on');
    await h.emit('session_start');
    expect(gateway.startSessionGateway).not.toHaveBeenCalled();
    expect(h.notify).toHaveBeenCalledWith(expect.stringContaining('restore them before starting'), 'warning');
  });
});

test.each(['session_start', 'before_provider_request'])(
  'a non-OMP %s starts the proxy beside static OMP routes',
  async (event) => {
    await fixture(async (dir) => {
      vi.stubEnv('TERSIO_HEADROOM_BIN', fakeExecutable(path.join(dir, 'bin'), 'headroom', 'exit 0', 'exit /b 0'));
      writeFileSync(path.join(dir, 'models.yml'), 'providers:\n  fallback:\n    baseUrl: http://127.0.0.1:8787/v1\n');
      const ensure = vi
        .spyOn(headroomRuntime, 'ensureHeadroomRuntime')
        .mockResolvedValue({ ok: true, detail: 'started' });
      const live = vi.spyOn(headroomRuntime, 'liveHeadroomUpstreams').mockReturnValue(null);
      // A proxy running on this machine must not answer for the fixture.
      const up = vi.spyOn(headroomRuntime, 'headroomRuntimeUp').mockResolvedValue(false);
      const stderr = vi.spyOn(console, 'error').mockImplementation(() => { });
      try {
        const on = vi.fn<ExtensionApi['on']>();
        await headroomExtension({ hostId: 'pi', on });
        const ctx: ExtensionCtx = { model: proxied, models: { current: () => proxied } };
        await on.mock.calls.find(([name]) => name === event)![1]({}, ctx);
        expect(ensure).toHaveBeenCalled();
        expect(stderr).not.toHaveBeenCalledWith(expect.stringContaining('existing OMP routes'));
      } finally {
        ensure.mockRestore();
        live.mockRestore();
        up.mockRestore();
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
  expect(headroomInstruction()).toContain(
    'If that tool is not available, re-run the source command or re-read the file.',
  );
});

test.each([
  ['absent', undefined],
  ['on', 'on'],
  ['inherit', 'inherit'],
] as const)(
  'unrelated OMP modes preserve the %s Headroom override; explicit off remains scoped',
  async (_name, value) => {
    await fixture(async () => {
      const file = path.join(process.env.TERSIO_HOME!, 'settings.json');
      mkdirSync(path.dirname(file), { recursive: true });
      const omp = value === undefined ? {} : { headroomDefault: value };
      writeFileSync(file, JSON.stringify({ headroomDefault: 'on', hosts: { omp, pi: { headroomDefault: 'on' } } }));
      gateway.startSessionGateway.mockResolvedValue({
        ok: true,
        detail: 'gateway started',
        gateway: {
          childPid: 44,
          compress: vi.fn<SessionGateway['compress']>(),
          close: vi.fn<SessionGateway['close']>(),
        },
      });
      const h = await harness();
      const on = vi.fn<ExtensionApi['on']>();
      const registerCommand = vi.fn<NonNullable<ExtensionApi['registerCommand']>>();
      comboExtension({
        hostId: 'omp',
        on,
        registerCommand,
        appendEntry: vi.fn<NonNullable<ExtensionApi['appendEntry']>>(),
      });
      for (const [name, arg] of [
        ['combo', 'lite'],
        ['ponytail', 'full'],
      ] as const) {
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
  },
);
