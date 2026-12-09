import { expect, test, vi } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { withHome } from '../helpers/env.ts';
import { runLitellm } from '../../cli/litellm.ts';
import {
  readHeadroomDefault,
  readLitellmCompression,
  saveComboSetup,
  saveLitellmGatewayEnabled,
  saveModeState,
  saveStatusVisible,
} from '../../extensions/shared/plugin-settings.ts';
import { storedProfile } from '../../cli/profile.ts';

function settingsFile(home: string): string {
  return path.join(home, '.tersio', 'settings.json');
}

function stored(home: string): Record<string, unknown> {
  return JSON.parse(readFileSync(settingsFile(home), 'utf8')) as Record<string, unknown>;
}

async function quietly(run: () => Promise<void>): Promise<{ out: string[]; err: string[]; code: number | undefined }> {
  const out: string[] = [];
  const err: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.join(' '));
  });
  const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    err.push(args.join(' '));
  });
  const previous = process.exitCode;
  process.exitCode = undefined;
  try {
    await run();
    return { out, err, code: process.exitCode };
  } finally {
    log.mockRestore();
    error.mockRestore();
    process.exitCode = previous;
  }
}

test('a write never copies legacy OMP plugin settings into the Tersio store', async () => {
  await withHome(async (home) => {
    // A machine that still keeps its settings in OMP's plugin lock file, with no Tersio file yet.
    const lockDir = path.join(home, '.omp', 'plugins');
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      path.join(lockDir, 'omp-plugins.lock.json'),
      JSON.stringify({ settings: { '@krtclcdy/tersio': { headroomDefault: 'on', accent: 'amber' } } }),
    );
    await quietly(() => runLitellm(['policy', 'gateway']));
    const written = stored(home);
    expect(written.litellmCompression).toBe('gateway');
    // The legacy keys stay where they are: this file only ever receives what was asked for.
    expect(written.headroomDefault).toBeUndefined();
    expect(written.accent).toBeUndefined();
  });
});

test('a mode or status write never snapshots the legacy store into this file', async () => {
  await withHome(async (home) => {
    const lockDir = path.join(home, '.omp', 'plugins');
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      path.join(lockDir, 'omp-plugins.lock.json'),
      JSON.stringify({
        settings: {
          '@krtclcdy/tersio': { cavemanDefault: 'ultra', ponytailDefault: 'full', accent: 'amber', statusVisible: false },
        },
      }),
    );
    // The three writers that still started from the merged store: each must persist only its patch.
    saveModeState('omp', { caveman: 'lite', rtk: 'on', ponytail: 'off', pstack: 'off', headroom: 'off', level: 'custom' });
    saveComboSetup('lite');
    saveStatusVisible('omp', true);
    const written = stored(home);
    for (const legacyOnly of ['accent', 'headroomDefault']) expect(written[legacyOnly]).toBeUndefined();
    // The patch itself landed, and reads still resolve the legacy values.
    expect(written.cavemanDefault).toBe('lite');
    expect((written.hosts as Record<string, Record<string, unknown>>).omp.statusVisible).toBe(true);
    expect((await storedProfile()).headroomDefault).toBe('off');
  });
});

test('a one-key write does not reset defaults that still live in the legacy store', async () => {
  await withHome(async (home) => {
    const lockDir = path.join(home, '.omp', 'plugins');
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      path.join(lockDir, 'omp-plugins.lock.json'),
      JSON.stringify({
        settings: {
          '@krtclcdy/tersio': {
            cavemanDefault: 'ultra',
            rtkDefault: true,
            ponytailDefault: 'full',
            headroomDefault: 'on',
          },
        },
      }),
    );
    const before = await storedProfile();
    expect(before.headroomDefault).toBe('on');

    await quietly(() => runLitellm(['policy', 'gateway']));

    // The file holds one key; every other default must still resolve from the legacy store.
    const after = await storedProfile();
    expect(after.headroomDefault).toBe('on');
    expect(after.rtkDefault).toBe(true);
    expect(after.ponytailDefault).toBe('full');
    expect(readHeadroomDefault()).toBe('on');
  });
});

test('policy writes the shared key, and --host writes only that host section', async () => {
  await withHome(async (home) => {
    await quietly(() => runLitellm(['policy', 'gateway']));
    expect(stored(home).litellmCompression).toBe('gateway');
    expect(stored(home).hosts).toBeUndefined();

    await quietly(() => runLitellm(['policy', 'off', '--host', 'omp']));
    expect((stored(home).hosts as Record<string, Record<string, unknown>>).omp?.litellmCompression).toBe('off');
    // The host section wins for its scope; every other host keeps the shared value.
    expect(readLitellmCompression('omp')).toBe('off');
    expect(readLitellmCompression('pi')).toBe('gateway');
    expect(readLitellmCompression()).toBe('gateway');
  });
});

test('an unknown policy is refused and writes nothing', async () => {
  await withHome(async (home) => {
    const { err, code } = await quietly(() => runLitellm(['policy', 'auto']));
    expect(err.join('\n')).toContain('invalid policy: auto');
    expect(code).toBe(1);
    expect(readLitellmCompression('omp')).toBe('local');
    expect(() => readFileSync(settingsFile(home), 'utf8')).toThrow(/ENOENT/);
  });
});

test('status reports the effective policy without writing', async () => {
  await withHome(async (home) => {
    await quietly(() => runLitellm(['policy', 'gateway', '--host', 'omp']));
    const before = readFileSync(settingsFile(home), 'utf8');
    const { out } = await quietly(() => runLitellm(['status', '--host', 'omp']));
    expect(out.join('\n')).toContain('LiteLLM compression policy for omp: gateway');
    expect(readFileSync(settingsFile(home), 'utf8')).toBe(before);
    const shared = await quietly(() => runLitellm([]));
    expect(shared.out.join('\n')).toContain('LiteLLM compression policy: local');
  });
});

test('a host section and a corrupt store never invent a policy', async () => {
  await withHome(async (home) => {
    mkdirSync(path.join(home, '.tersio'), { recursive: true });
    writeFileSync(settingsFile(home), '{ not json', 'utf8');
    expect(readLitellmCompression('omp')).toBe('local');
    const { out } = await quietly(() => runLitellm(['status']));
    expect(out.join('\n')).toContain(': local');
  });
});

test('selecting the gateway policy warns when no managed gateway is up', async () => {
  await withHome(async () => {
    // No settings at all: the managed stack was never enabled, so nothing can compress these models.
    const { out } = await quietly(() => runLitellm(['policy', 'gateway']));
    expect(out.join('\n')).toContain('no managed gateway is up');
  });
});

test('the gateway policy still warns when the managed stack is enabled but nothing answers', async () => {
  await withHome(async (home) => {
    mkdirSync(path.join(home, '.tersio'), { recursive: true });
    writeFileSync(
      settingsFile(home),
      JSON.stringify({ litellmGatewayEnabled: true }),
    );
    // The flag alone is not proof: the probe reaches a port nothing listens on here, so the
    // warning fires. Moving the gateway off 4000 keeps a real local proxy out of the assertion.
    writeFileSync(settingsFile(home), JSON.stringify({ litellmGatewayEnabled: true, litellmGatewayPort: 1 }));
    const { out } = await quietly(() => runLitellm(['policy', 'gateway']));
    expect(out.join('\n')).toContain('no managed gateway is up');
  });
});

test('leaving the gateway policy stops the guardrail that would otherwise double-compress', async () => {
  await withHome(async (home) => {
    await quietly(() => runLitellm(['policy', 'gateway']));
    saveLitellmGatewayEnabled(true);
    // A developer's real proxy on 4000 would answer the probe and turn "no stack" into a stop.
    writeFileSync(settingsFile(home), JSON.stringify({ litellmGatewayEnabled: true, litellmGatewayPort: 1 }));
    // No stack answers in a test home, so the policy must not claim it stopped one.
    const { out } = await quietly(() => runLitellm(['policy', 'local']));
    expect(out.join('\n')).toContain('policy: local');
    expect(out.join('\n')).not.toContain('Managed gateway stopped');
    expect(readLitellmCompression('omp')).toBe('local');
  });
});

test('set moves a port, and refuses the values that cannot work', async () => {
  await withHome(async (home) => {
    await quietly(() => runLitellm(['init']));
    const moved = await quietly(() => runLitellm(['set', 'litellmGatewayPort', '4123']));
    expect(moved.code, moved.err.join('\n')).toBeUndefined();
    expect(stored(home).litellmGatewayPort).toBe(4123);
    const status = await quietly(() => runLitellm(['status']));
    expect(status.out.join('\n')).toContain('gateway down on 127.0.0.1:4123');

    // A moved compressor port must name the file the guardrail lives in.
    const compressor = await quietly(() => runLitellm(['set', 'litellmCompressorPort', '9100']));
    expect(compressor.out.join('\n')).toContain('api_base to http://127.0.0.1:9100');

    const clash = await quietly(() => runLitellm(['set', 'litellmGatewayPort', '9100']));
    expect(clash.err.join('\n')).toContain('already the compressor port');
    expect(clash.code).toBe(1);

    for (const [value, expected] of [
      ['nope', 'invalid port'],
      ['70000', 'invalid port'],
    ] as const) {
      const bad = await quietly(() => runLitellm(['set', 'litellmGatewayPort', value]));
      expect(bad.err.join('\n')).toContain(expected);
      expect(bad.code).toBe(1);
    }
    expect(stored(home).litellmGatewayPort).toBe(4123);

    const unknown = await quietly(() => runLitellm(['set', 'litellmWhatever', '1']));
    expect(unknown.err.join('\n')).toContain('unknown setting');
    expect(unknown.code).toBe(1);

    const config = await quietly(() => runLitellm(['set', 'litellmGatewayConfig', 'alt.yaml']));
    expect(stored(home).litellmGatewayConfig).toBe(path.resolve('alt.yaml'));
    expect(config.out.join('\n')).toContain(path.resolve('alt.yaml'));
  });
});
