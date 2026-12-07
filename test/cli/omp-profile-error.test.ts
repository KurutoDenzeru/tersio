import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { getOmpAgentDir, getOmpPluginsDir } from '../../cli/common.ts';
import { withHome } from '../helpers/env.ts';

afterEach(() => vi.unstubAllEnvs());

test.each([
  { omp: ' ../escape\n', pi: '../legacy', setting: 'OMP_PROFILE=" ../escape\\n"' },
  { omp: undefined, pi: '../legacy', setting: 'PI_PROFILE="../legacy"' },
])('invalid profile reports the selected setting: $setting', ({ omp, pi, setting }) => {
  withHome(() => {
    vi.stubEnv('OMP_PROFILE', omp);
    vi.stubEnv('PI_PROFILE', pi);
    for (const getPath of [getOmpAgentDir, getOmpPluginsDir]) {
      expect(getPath).toThrow(`Invalid OMP profile: ${setting}`);
    }
  });
});

test('valid OMP_PROFILE takes precedence over an invalid PI_PROFILE', () => {
  withHome((home) => {
    vi.stubEnv('OMP_PROFILE', 'work');
    vi.stubEnv('PI_PROFILE', '../legacy');
    vi.stubEnv('PI_CONFIG_DIR', undefined);
    vi.stubEnv('PI_CODING_AGENT_DIR', undefined);
    vi.stubEnv('XDG_DATA_HOME', undefined);
    expect(getOmpAgentDir()).toBe(path.join(home, '.omp', 'profiles', 'work', 'agent'));
    expect(getOmpPluginsDir()).toBe(path.join(home, '.omp', 'profiles', 'work', 'plugins'));
  });
});

test.each(['../escape', ''])('invalid MCP profile reports its flag: %j', (profile) => {
  withHome(() => {
    vi.stubEnv('OMP_PROFILE', '../environment');
    vi.stubEnv('PI_PROFILE', '../legacy');
    const argv = process.argv;
    process.argv = [...argv.slice(0, 2), 'mcp', `--tersio-omp-profile=${profile}`];
    try {
      for (const getPath of [getOmpAgentDir, getOmpPluginsDir]) {
        expect(getPath).toThrow(`Invalid OMP profile: --tersio-omp-profile=${JSON.stringify(profile)}`);
      }
    } finally {
      process.argv = argv;
    }
  });
});
