// One owner per request: a `litellm` model is compressed locally only when the policy says `local`.
import {mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {expect, test, vi} from 'vitest';

// The mock must carry the real signature, so a changed gateway shape fails here.
import type {SessionGateway, startSessionGateway} from '../../extensions/shared/headroom-session-gateway.ts';
import headroomExtension from '../../extensions/headroom/index.ts';
import type {LitellmCompression} from '../../extensions/shared/plugin-settings.ts';
import {saveLitellmCompression} from '../../extensions/shared/plugin-settings.ts';
import {resetSharedComboState} from '../../extensions/shared/session-state.ts';
import {resetSessionGatewayPool} from '../../extensions/shared/headroom-gateway-pool.ts';
import type {AgentModel, ExtensionApi, ExtensionCtx} from '../../extensions/shared/types.ts';
import {setOmpHostPaths} from '../../extensions/shared/utils.ts';
import {fakeExecutable, withHome} from '../helpers/env.ts';

const gateway = vi.hoisted(() => ({ startSessionGateway: vi.fn<typeof startSessionGateway>() }));
vi.mock('../../extensions/shared/headroom-session-gateway.ts', () => gateway);

const codex: AgentModel = {
  id: 'gpt-6.2-sol',
  provider: 'openai-codex',
  api: 'openai-codex-responses',
  baseUrl: 'https://codex.example/',
};
const openrouter: AgentModel = {
  id: 'openrouter/free',
  provider: 'openrouter',
  api: 'openrouter',
  baseUrl: 'https://openrouter.ai/api/v1',
};
const litellmChat: AgentModel = {
  id: 'coding-gw',
  provider: 'litellm',
  api: 'openai-completions',
  baseUrl: 'http://127.0.0.1:4000/v1',
};
const litellmResponses: AgentModel = { ...litellmChat, api: 'openai-responses' };
const typesafe: AgentModel = {
  id: 'jev-preview',
  provider: 'typesafe',
  api: 'openai-decisions',
  baseUrl: 'https://typesafe.example/v1',
};

async function fixture(
  policy: LitellmCompression,
  run: () => Promise<void>,
  host: 'omp' | 'pi' = 'omp',
): Promise<void> {
  await withHome(async (home) => {
    const dir = path.join(home, '.omp', 'agent');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'config.yml'), 'modelRoles:\n  default: commandcode/demo\n');
    writeFileSync(path.join(dir, 'models.yml'), 'providers:\n  commandcode:\n    api: openai-completions\n');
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
    vi.stubEnv('TERSIO_HEADROOM_BIN', fakeExecutable(path.join(dir, 'bin'), 'headroom', 'exit 0', 'exit /b 0'));
    setOmpHostPaths(dir);
    resetSharedComboState();
    saveLitellmCompression(host, policy);
    gateway.startSessionGateway.mockReset().mockResolvedValue({ ok: false, detail: 'test Headroom child unavailable' });
    resetSessionGatewayPool();
    try {
      await run();
    } finally {
      setOmpHostPaths(null);
      resetSharedComboState();
      vi.unstubAllEnvs();
    }
  });
}

async function harness(model: AgentModel, hostId: 'omp' | 'pi' = 'omp') {
  const on = vi.fn<ExtensionApi['on']>();
  const notify = vi.fn<(message: string, level?: string) => void>();
  const ctx: ExtensionCtx = {
    model,
    models: { current: () => model, list: () => [model] } as ExtensionCtx['models'],
    ui: { notify },
    sessionManager: { getBranch: () => [{ type: 'custom', customType: 'headroom-mode', data: { mode: 'on' } }] },
  };
  await headroomExtension({
    hostId,
    on,
    setLabel() {},
    registerCommand() {},
    registerTool() {},
    appendEntry() {},
  } as unknown as ExtensionApi);
  const handler = (name: string) => on.mock.calls.find(([event]) => event === name)![1];
  return {
    notify,
    emit: (event: string) => handler(event)({ systemPrompt: ['base'] }, ctx),
    emitPayload: (payload: unknown) => handler('before_provider_request')({ payload }, ctx),
  };
}

const cases: Array<{
  policy: LitellmCompression;
  model: AgentModel;
  calls: number;
  notice?: string;
}> = [
  { policy: 'local', model: codex, calls: 1 },
  { policy: 'local', model: openrouter, calls: 1 },
  { policy: 'local', model: litellmChat, calls: 1 },
  { policy: 'local', model: litellmResponses, calls: 1 },
  { policy: 'local', model: typesafe, calls: 0 },
  { policy: 'gateway', model: codex, calls: 1 },
  { policy: 'gateway', model: openrouter, calls: 1 },
  { policy: 'gateway', model: litellmChat, calls: 0, notice: 'LiteLLM compression policy is gateway' },
  { policy: 'gateway', model: litellmResponses, calls: 0, notice: 'LiteLLM compression policy is gateway' },
  { policy: 'off', model: codex, calls: 1 },
  { policy: 'off', model: litellmChat, calls: 0, notice: 'LiteLLM compression policy is off' },
];

test.each(cases)(
  'policy $policy on $model.provider/$model.api compresses $calls time(s)',
  async ({ policy, model, calls, notice }) => {
    await fixture(policy, async () => {
      const compress = vi.fn<SessionGateway['compress']>(async (payload) => ({ ...payload, compressed: true }));
      gateway.startSessionGateway.mockResolvedValue({
        ok: true,
        detail: 'gateway started',
        gateway: { childPid: 42, close: vi.fn<SessionGateway['close']>(), compress },
      });
      const h = await harness(model);
      await h.emit('session_start');
      const payload = { model: model.id, messages: [{ role: 'user', content: 'hello' }] };
      const out = await h.emitPayload(payload);
      expect(compress).toHaveBeenCalledTimes(calls);
      if (calls === 1) {
        expect(compress).toHaveBeenCalledWith(payload, model.id, undefined, undefined);
        expect(out).toEqual({ ...payload, compressed: true });
      } else {
        expect(out, 'a skipped request is never replaced').toBeUndefined();
        expect(compress).not.toHaveBeenCalled();
      }
      const noticed = h.notify.mock.calls.filter(([message]) => notice && message.includes(notice));
      expect(noticed, 'the skip is stated, not silent').toHaveLength(notice ? 1 : 0);
    });
  },
);

test('a return to gateway after a local turn warns again', async () => {
  await fixture('gateway', async () => {
    const compress = vi.fn<SessionGateway['compress']>(async (payload) => payload);
    gateway.startSessionGateway.mockResolvedValue({
      ok: true,
      detail: 'gateway started',
      gateway: { childPid: 42, close: vi.fn<SessionGateway['close']>(), compress },
    });
    const h = await harness(litellmChat);
    await h.emit('session_start');
    const policyNotices = () =>
      h.notify.mock.calls.filter(([message]) => message.includes('LiteLLM compression policy is gateway')).length;
    await h.emitPayload({ model: litellmChat.id, messages: [] });
    expect(policyNotices()).toBe(1);
    // A local turn leaves the last emitted warning as the gateway text; the second gateway notice
    // must not be swallowed by that shortcut.
    saveLitellmCompression('omp', 'local');
    await h.emitPayload({ model: litellmChat.id, messages: [] });
    expect(compress).toHaveBeenCalledTimes(1);
    saveLitellmCompression('omp', 'gateway');
    await h.emitPayload({ model: litellmChat.id, messages: [] });
    expect(policyNotices()).toBe(2);
  });
});

test('the litellm notice fires once per policy change, not once per request', async () => {
  await fixture('gateway', async () => {
    const compress = vi.fn<SessionGateway['compress']>(async (payload) => payload);
    gateway.startSessionGateway.mockResolvedValue({
      ok: true,
      detail: 'gateway started',
      gateway: { childPid: 42, close: vi.fn<SessionGateway['close']>(), compress },
    });
    const h = await harness(litellmChat);
    await h.emit('session_start');
    for (let i = 0; i < 3; i += 1) await h.emitPayload({ model: litellmChat.id, messages: [] });
    expect(
      h.notify.mock.calls.filter(([message]) => message.includes('LiteLLM compression policy is gateway')),
    ).toHaveLength(1);
    // A new policy is a new fact: the notice must fire again for it, once.
    saveLitellmCompression('omp', 'off');
    for (let i = 0; i < 2; i += 1) await h.emitPayload({ model: litellmChat.id, messages: [] });
    expect(
      h.notify.mock.calls.filter(([message]) => message.includes('LiteLLM compression policy is off')),
    ).toHaveLength(1);
    // Back under local the notice state clears, so a later gateway switch warns again.
    saveLitellmCompression('omp', 'local');
    await h.emitPayload({ model: litellmChat.id, messages: [] });
    saveLitellmCompression('omp', 'gateway');
    await h.emitPayload({ model: litellmChat.id, messages: [] });
    expect(
      h.notify.mock.calls.filter(([message]) => message.includes('LiteLLM compression policy is gateway')),
    ).toHaveLength(2);
  });
});

test('pi host: gateway and off policies skip litellm models with one notice', async () => {
  for (const policy of ['gateway', 'off'] as const) {
    await fixture(
      policy,
      async () => {
        const h = await harness(litellmChat, 'pi');
        await h.emit('session_start');
        const out = await h.emitPayload({ model: litellmChat.id, messages: [] });
        expect(out).toBeUndefined();
        expect(
          h.notify.mock.calls.filter(([message]) => message.includes(`LiteLLM compression policy is ${policy}`)),
        ).toHaveLength(1);
      },
      'pi',
    );
  }
});

test('a native request compresses under every policy and never sees the litellm notice', async () => {
  for (const policy of ['local', 'gateway', 'off'] as const) {
    await fixture(policy, async () => {
      const compress = vi.fn<SessionGateway['compress']>(async (payload) => payload);
      gateway.startSessionGateway.mockResolvedValue({
        ok: true,
        detail: 'gateway started',
        gateway: { childPid: 42, close: vi.fn<SessionGateway['close']>(), compress },
      });
      const h = await harness(codex);
      await h.emit('session_start');
      await h.emitPayload({ model: codex.id, messages: [] });
      expect(compress, policy).toHaveBeenCalledTimes(1);
      expect(h.notify.mock.calls.filter(([message]) => message.includes('LiteLLM compression policy'))).toHaveLength(0);
    });
  }
});
