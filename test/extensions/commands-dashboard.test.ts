import {EventEmitter} from 'node:events';
import type * as ChildProcessModule from 'node:child_process';
import {mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {afterEach, expect, test, vi} from 'vitest';
import type {ExtensionApi} from '../../extensions/shared/types.ts';
import {withHome} from '../helpers/env.ts';

type SpawnedChild = EventEmitter & { unref: () => void };

const spawnMock = vi.hoisted(() => vi.fn<(...args: Parameters<typeof ChildProcessModule.spawn>) => SpawnedChild>());
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof ChildProcessModule>()),
  spawn: spawnMock,
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  spawnMock.mockReset();
});

async function fixture(
  service: string,
  disabled: boolean,
  run: (start: () => void, child: EventEmitter) => Promise<void>,
): Promise<void> {
  await withHome(async (home) => {
    vi.resetModules();
    const dir = path.join(home, '.omp', 'agent');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          tersio: {
            command: '/private/launcher',
            args: ['/private/tersio.js', 'mcp', '--dashboard', '--port', '4567', '--open'],
          },
        },
        disabledServers: disabled ? ['tersio'] : [],
      }),
    );
    vi.stubEnv('PI_CODING_AGENT_DIR', dir);
    vi.stubEnv('OMP_PROFILE', undefined);
    vi.stubEnv('PI_PROFILE', undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn<() => Promise<unknown>>(async () => ({ ok: true, json: async () => ({ service }) })),
    );
    const child = Object.assign(new EventEmitter(), { unref: vi.fn<() => void>() });
    spawnMock.mockReturnValue(child);
    const on = vi.fn<ExtensionApi['on']>();
    // Reload for a fresh module-scoped dashboardStarted state per test.
    const { default: commands } = await import('../../extensions/commands/index.ts');
    commands({ hostId: 'omp', on } as ExtensionApi);
    const handler = on.mock.calls.find(([name]) => name === 'session_start')![1];
    await run(() => {
      handler({}, { hasUI: true });
    }, child);
  });
}

test('dashboard startup uses the configured launcher and does not open a foreign listener', async () => {
  await fixture('foreign', false, async (start) => {
    start();
    await vi.waitFor(() =>
      expect(spawnMock).toHaveBeenCalledWith(
        '/private/launcher',
        ['/private/tersio.js', 'dashboard', '--port', '4567', '--open'],
        expect.objectContaining({ detached: true, stdio: 'ignore' }),
      ),
    );
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });
});

test('an existing Tersio dashboard opens only its verified URL', async () => {
  await fixture('tersio-dashboard', false, async (start) => {
    start();
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
    expect(spawnMock.mock.calls[0][1]).toContain('http://127.0.0.1:4567/');
    expect(spawnMock.mock.calls[0][0]).not.toBe('/private/launcher');
  });
});

test('a disabled MCP entry never starts the dashboard', async () => {
  await fixture('foreign', true, async (start) => {
    start();
    // Let the async preflight reach a spawn if the disabled flag ever regresses.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

test('a failed optional dashboard launch can be retried', async () => {
  await fixture('foreign', false, async (start, child) => {
    start();
    await vi.waitFor(() => expect(child.listenerCount('error')).toBe(1));
    child.emit('error', new Error('missing launcher'));
    start();
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
  });
});
