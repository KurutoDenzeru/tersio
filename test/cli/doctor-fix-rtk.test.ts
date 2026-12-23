import { beforeEach, expect, test, vi } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runDoctorRepairs } from '../../cli/doctor-fix.ts';
import { setClaudeRtkHook } from '../../extensions/shared/claude-state.ts';
import type * as HostsModule from '../../cli/hosts.ts';
import type * as WiringModule from '../../cli/rtk-wiring.ts';
import { fakeRtkBin, withHome } from '../helpers/env.ts';

const controls = vi.hoisted(() => ({
  hosts: vi.fn<() => HostsModule.HostEntry[]>(() => []),
  wire: vi.fn<(bin: string, host: string) => Promise<void>>(),
}));

vi.mock('../../cli/hosts.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof HostsModule>()),
  detectHosts: controls.hosts,
}));
vi.mock('../../cli/rtk-wiring.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof WiringModule>()),
  wireRtk: controls.wire,
}));

beforeEach(() => {
  vi.clearAllMocks();
  // rtk init writes Claude's hook whatever the preference says.
  controls.wire.mockImplementation(async (_bin, host) => {
    if (host === 'claude') setClaudeRtkHook(true);
  });
});

async function repair(installed: HostsModule.HostEntry[], check: (claudeSettings: string) => void): Promise<void> {
  await withHome(async (home) => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
    try {
      controls.hosts.mockReturnValue(installed);
      fakeRtkBin(path.join(home, '.bun', 'bin'));
      const claude = path.join(home, '.claude', 'settings.json');
      mkdirSync(path.dirname(claude), { recursive: true });
      writeFileSync(claude, '{}');
      mkdirSync(path.join(home, '.tersio'), { recursive: true });
      writeFileSync(
        path.join(home, '.tersio', 'settings.json'),
        JSON.stringify({ hosts: { claude: { rtkDefault: false } } }),
      );
      expect(await runDoctorRepairs(['rtk'])).toEqual([]);
      check(readFileSync(claude, 'utf8'));
    } finally {
      vi.unstubAllEnvs();
    }
  });
}

test('the rtk repair leaves no Claude hook when the preference is off', async () => {
  await repair(
    [
      {
        id: 'claude',
        label: 'Claude Code',
        bin: 'claude',
        installCmd: 'install',
        removeCmd: 'remove',
        installed: true,
        declared: null,
        via: 'tree',
        version: null,
        dir: '',
      },
    ],
    (settings) => expect(settings).not.toContain('rtk hook claude'),
  );
});

test('the rtk repair never wires a host that is not installed', async () => {
  await repair([], () => expect(controls.wire).not.toHaveBeenCalledWith(expect.anything(), 'claude', expect.anything()));
});
