import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import headroomExtension, { headroomInstruction } from '../../extensions/headroom/index.ts';
import comboExtension from '../../extensions/combo/index.ts';
import { isHeadroomCompatibleApi } from '../../extensions/shared/headroom-proxy.ts';
import { getSharedComboState, resetSharedComboState, setSharedComboMode } from '../../extensions/shared/session-state.ts';
import type { AgentModel, ExtensionApi, ExtensionCtx } from '../../extensions/shared/types.ts';
import { setOmpHostPaths } from '../../extensions/shared/utils.ts';
import { withHome } from '../helpers/env.ts';

const direct: AgentModel = {
  id: 'demo', provider: 'commandcode', api: 'openai-completions', baseUrl: 'https://provider.example/v1',
};
const proxied: AgentModel = { ...direct, baseUrl: 'http://127.0.0.1:8787/v1' };
const warning = 'Headroom: an existing OMP proxy route may send prompts and credentials to the wrong upstream. Restore the original endpoint manually before continuing; requests are not blocked.';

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
    try {
      await run(dir);
    } finally {
      setOmpHostPaths(null);
      resetSharedComboState();
      vi.unstubAllEnvs();
    }
  });
}

function harness(model: AgentModel = direct, mode: 'on' | 'off' = 'off') {
  const on = vi.fn<ExtensionApi['on']>();
  const registerCommand = vi.fn<NonNullable<ExtensionApi['registerCommand']>>();
  const setModel = vi.fn<NonNullable<ExtensionApi['setModel']>>(async () => true);
  const appendEntry = vi.fn<NonNullable<ExtensionApi['appendEntry']>>();
  const notify = vi.fn<(message: string, level?: string) => void>();
  const abort = vi.fn();
  const ctx: ExtensionCtx & { abort: () => void } = {
    model, models: { current: () => model }, ui: { notify }, abort,
    sessionManager: { getBranch: () => [{ type: 'custom', customType: 'headroom-mode', data: { mode } }] },
  };
  headroomExtension({ hostId: 'omp', on, setModel, appendEntry, registerCommand });
  return {
    setModel, appendEntry, notify, abort, ctx,
    command: (arg: string) => registerCommand.mock.calls.find(([name]) => name === 'headroom')![1].handler(arg, ctx),
    emit: (event: string, requestModel?: AgentModel) => on.mock.calls.find(([name]) => name === event)![1](
      { systemPrompt: ['base'] }, requestModel ? { ...ctx, model: requestModel, models: { current: () => requestModel } } : ctx,
    ),
  };
}

test('refuses OMP activation without persisting mode, routing models, or registering MCP', async () => {
  await fixture(async (dir) => {
    const before = readFileSync(path.join(dir, 'models.yml'), 'utf8');
    const h = harness();
    await h.command('on');
    expect(h.notify).toHaveBeenCalledWith(expect.stringContaining('disabled for OMP'), 'warning');
    expect(h.appendEntry).not.toHaveBeenCalled();
    expect(h.setModel).not.toHaveBeenCalled();
    expect(getSharedComboState().headroom).toBe('off');
    expect(readFileSync(path.join(dir, 'models.yml'), 'utf8')).toBe(before);
    expect(existsSync(path.join(process.env.TERSIO_HOME!, 'settings.json'))).toBe(false);
    expect(existsSync(path.join(dir, 'mcp.json'))).toBe(false);
  });
});

test('a persisted OMP on mode does not rewrite a live model or claim compression', async () => {
  await fixture(async (dir) => {
    const before = readFileSync(path.join(dir, 'models.yml'), 'utf8');
    const h = harness(direct, 'on');
    await h.emit('session_start');
    expect(await h.emit('before_agent_start')).toBeUndefined();
    expect(h.notify).toHaveBeenCalledWith(expect.stringContaining('disabled for OMP'), 'warning');
    expect(h.setModel).not.toHaveBeenCalled();
    expect(h.appendEntry).not.toHaveBeenCalled();
    expect(h.abort).not.toHaveBeenCalled();
    expect(getSharedComboState().headroom).toBe('off');
    expect(readFileSync(path.join(dir, 'models.yml'), 'utf8')).toBe(before);
    expect(readFileSync(path.join(dir, 'config.yml'), 'utf8')).toBe('modelRoles:\n  default: commandcode/demo\n');
  });
});

test('shared mode updates cannot enable OMP Headroom', async () => {
  await fixture(async () => {
    harness();
    setSharedComboMode('headroom', 'on');
    expect(getSharedComboState().headroom).toBe('off');
  });
});

test.each(['on', 'off'] as const)('warns about an existing fallback route without claiming it was blocked, mode %s', async (mode) => {
  await fixture(async (dir) => {
    const models = 'providers:\n  commandcode:\n    # tersio-headroom-upstream: https://provider.example/v1\n    baseUrl: http://127.0.0.1:8787/v1\n';
    writeFileSync(path.join(dir, 'models.yml'), models);
    const h = harness(direct, mode);
    await h.emit('session_start');
    await h.emit('before_provider_request', proxied);
    expect(h.notify).toHaveBeenCalledWith(warning, 'warning');
    expect(h.abort).not.toHaveBeenCalled();
    expect(h.setModel).not.toHaveBeenCalled();
    expect(readFileSync(path.join(dir, 'models.yml'), 'utf8')).toBe(models);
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
    const h = harness();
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
