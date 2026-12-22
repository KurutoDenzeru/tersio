import {mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {expect, test, vi} from 'vitest';
import codegraphExtension from '../../extensions/codegraph/hosts.ts';
import {ensureInitializedAndWatching, releaseWatching} from '../../extensions/codegraph/client.ts';
import type {ExtensionApi, ExtensionCtx, SystemPromptEvent} from '../../extensions/shared/types.ts';
import {withHome} from '../helpers/env.ts';

vi.mock('../../extensions/codegraph/client.ts', () => ({
  ensureInitializedAndWatching: vi.fn<() => Promise<boolean>>().mockResolvedValue(true),
  exploreSymbol: vi.fn<() => void>(),
  getCodeGraphStatus: vi.fn<() => void>(),
  indexCodeGraph: vi.fn<() => void>(),
  onToolFinished: vi.fn<() => void>(),
  releaseWatching: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  stopWatching: vi.fn<() => void>(),
  syncCodeGraph: vi.fn<() => void>(),
}));

function createHarness(hostId: 'omp' | 'pi', cwd?: string) {
  const handlers = new Map<string, (event: unknown, ctx?: ExtensionCtx) => unknown>();
  const pi: ExtensionApi = {
    hostId,
    cwd,
    ...(hostId === 'omp' ? { zod: { z: {} } } : {}),
    on<E>(event: string, handler: (event: E, ctx: ExtensionCtx) => unknown) {
      handlers.set(event, (value, ctx = {}) => handler(value as E, ctx));
    },
  };
  codegraphExtension(pi);
  return handlers;
}

test('OMP respects scoped CodeGraph defaults and declines guidance when off', async () => {
  await withHome(async (home) => {
    const project = path.join(home, 'project');
    const settings = path.join(home, '.tersio', 'settings.json');
    mkdirSync(path.join(project, '.git'), { recursive: true });
    mkdirSync(path.dirname(settings), { recursive: true });
    const handlers = createHarness('omp');
    const start = handlers.get('session_start');
    const beforeStart = handlers.get('before_agent_start');
    if (!start || !beforeStart) throw new Error('CodeGraph session hooks were not registered');
    const ctx: ExtensionCtx = { cwd: project };

    writeFileSync(settings, JSON.stringify({ codegraphDefault: 'on', hosts: { omp: { codegraphDefault: 'off' } } }));
    await start({}, ctx);
    expect(ensureInitializedAndWatching).not.toHaveBeenCalled();
    const offEvent: SystemPromptEvent = { systemPrompt: ['User text'] };
    expect(await beforeStart(offEvent, ctx)).toBeUndefined();

    writeFileSync(settings, JSON.stringify({ codegraphDefault: 'off', hosts: { omp: { codegraphDefault: 'on' } } }));
    await start({}, ctx);
    expect(ensureInitializedAndWatching).toHaveBeenCalledOnce();

    const event: SystemPromptEvent = { systemPrompt: ['User text'] };
    const injected = (await beforeStart(event, ctx)) as { systemPrompt: string[] };
    expect(injected.systemPrompt).toEqual(['User text', expect.stringContaining('exact symbols or paths')]);
    expect(await beforeStart({ systemPrompt: injected.systemPrompt }, ctx)).toBeUndefined();
  });
});

test('Pi guidance uses fresh defaults, appends safely, deduplicates, and tolerates missing event', async () => {
  await withHome(async (home) => {
    const settings = path.join(home, '.tersio', 'settings.json');
    mkdirSync(path.dirname(settings), { recursive: true });
    const handlers = createHarness('pi', home);
    const beforeStart = handlers.get('before_agent_start');
    if (!beforeStart) throw new Error('before_agent_start was not registered');

    const event: SystemPromptEvent = {
      systemPrompt: 'User prompt',
      systemPromptOptions: { appendSystemPrompt: 'Existing append text' },
    };
    await beforeStart(event);
    expect(event.systemPromptOptions?.appendSystemPrompt).toContain('Existing append text');
    expect(event.systemPromptOptions?.appendSystemPrompt).toContain('exact symbols or paths');
    expect(event.systemPromptOptions?.appendSystemPrompt).toContain('callers and dependencies');
    const prompt = event.systemPromptOptions?.appendSystemPrompt;
    await beforeStart(event);
    expect(event.systemPromptOptions?.appendSystemPrompt).toBe(prompt);
    await beforeStart(undefined);

    writeFileSync(settings, JSON.stringify({ codegraphDefault: 'off' }));
    const optedOut: SystemPromptEvent = { systemPrompt: 'User prompt' };
    expect(await beforeStart(optedOut)).toBeUndefined();
    expect(optedOut.systemPrompt).toBe('User prompt');
  });
});

test('each session releases its own hold', async () => {
  await withHome(async (home) => {
    const project = path.join(home, 'project');
    mkdirSync(path.join(project, '.git'), { recursive: true });
    vi.mocked(ensureInitializedAndWatching).mockClear();
    const sessions = [createHarness('pi', project), createHarness('pi', project)];
    for (const handlers of sessions) await handlers.get('session_start')?.({}, { cwd: project });
    const [first, second] = vi.mocked(ensureInitializedAndWatching).mock.calls.map((call) => call[2]);
    expect(first).toBeDefined();
    expect(second).not.toBe(first);

    await sessions[0]?.get('session_shutdown')?.({}, { cwd: project });
    expect(releaseWatching).toHaveBeenCalledOnce();
    expect(releaseWatching).toHaveBeenCalledWith(first);
  });
});

test('Pi removes a stale CodeGraph prompt section when switched off', async () => {
  await withHome(async (home) => {
    const settings = path.join(home, '.tersio', 'settings.json');
    mkdirSync(path.dirname(settings), { recursive: true });
    const handlers = createHarness('pi', home);
    const beforeStart = handlers.get('before_agent_start');
    if (!beforeStart) throw new Error('before_agent_start was not registered');

    const event: SystemPromptEvent = {
      systemPrompt: 'User prompt',
      systemPromptOptions: { appendSystemPrompt: 'Other append', sections: { 'other-section': 'Other section' } },
    };
    await beforeStart(event);
    expect(event.systemPrompt).toBe('User prompt');
    expect(event.systemPromptOptions?.sections?.['codegraph-search']).toContain('exact symbols or paths');
    expect(event.systemPromptOptions?.sections?.['other-section']).toBe('Other section');
    expect(event.systemPromptOptions?.appendSystemPrompt).toBe('Other append');

    writeFileSync(settings, JSON.stringify({ codegraphDefault: 'off' }));
    expect(await beforeStart(event)).toBeUndefined();
    expect(event.systemPromptOptions?.sections).not.toHaveProperty('codegraph-search');
    expect(event.systemPromptOptions?.sections?.['other-section']).toBe('Other section');
    expect(event.systemPromptOptions?.appendSystemPrompt).toBe('Other append');
    expect(event.systemPrompt).toBe('User prompt');
  });
});
