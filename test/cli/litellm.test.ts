import { expect, test, vi } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gatewayStateFile, litellmGatewaySettings } from '../../extensions/shared/litellm-runtime.ts';
import path, { dirname } from 'node:path';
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

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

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

test('a policy change away from gateway is allowed when nothing of ours answers', async () => {
  await withHome(async (home) => {
    await quietly(() => runLitellm(['policy', 'gateway']));
    saveLitellmGatewayEnabled(true);
    // The policy survives: this file must not drop the gateway value the assertion is about.
    writeFileSync(
      settingsFile(home),
      JSON.stringify({ litellmCompression: 'gateway', litellmGatewayEnabled: true, litellmGatewayPort: 1 }),
    );
    expect(readLitellmCompression('omp')).toBe('gateway');
    const { out } = await quietly(() => runLitellm(['policy', 'local']));
    expect(out.join('\n')).toContain('policy: local');
    expect(readLitellmCompression('omp')).toBe('local');
  });
});

test('disable names the order that works, since changing the policy is refused while the stack answers', async () => {
  await withHome(async () => {
    await quietly(() => runLitellm(['policy', 'gateway', '--host', 'omp']));
    saveLitellmGatewayEnabled(true);
    const server = createServer((_req, res) => {
      res.writeHead(200).end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      mkdirSync(dirname(gatewayStateFile()), { recursive: true });
      writeFileSync(
        gatewayStateFile(),
        JSON.stringify({
          startedAt: new Date().toISOString(),
          config: 'x',
          gateway: { pid: process.pid, port },
          compressor: { pid: process.pid, port },
        }),
      );
      const { err, code } = await quietly(() => runLitellm(['disable']));
      expect(code).toBe(1);
      const text = err.join('\n');
      // The first step must be the one that is not refused, in that order.
      expect(text).toContain('tersio litellm stop, then: tersio litellm policy local --host omp, then: tersio litellm disable');
      expect(text).toContain('--force');
      // Nothing was stopped or cleared: a refused disable must not half-apply.
      expect(readLitellmCompression('omp')).toBe('gateway');
      expect(litellmGatewaySettings().enabled).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test('disable with nothing recorded stops nothing and clears the flag', async () => {
  await withHome(async () => {
    saveLitellmGatewayEnabled(true);
    const { out, code } = await quietly(() => runLitellm(['disable']));
    expect(code).toBeUndefined();
    expect(out.join('\n')).toContain('nothing to stop');
    expect(litellmGatewaySettings().enabled).toBe(false);
  });
});

test('a policy change away from gateway is refused while our stack answers', async () => {
  await withHome(async () => {
    await quietly(() => runLitellm(['policy', 'gateway', '--host', 'omp']));
    // A real loopback stack: the proxy is the transport for litellm/... models, so it must not be
    // stopped behind the user's back, and its guardrail keeps compressing if it is left running.
    const server = createServer((_req, res) => {
      res.writeHead(200).end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      mkdirSync(dirname(gatewayStateFile()), { recursive: true });
      writeFileSync(
        gatewayStateFile(),
        JSON.stringify({
          startedAt: new Date().toISOString(),
          config: 'x',
          gateway: { pid: process.pid, port },
          compressor: { pid: process.pid, port },
        }),
      );
      const { err, code } = await quietly(() => runLitellm(['policy', 'off', '--host', 'omp']));
      expect(code).toBe(1);
      expect(err.join('\n')).toContain('stopping it would cut off litellm models');
      expect(err.join('\n')).toContain('tersio litellm stop');
      // Nothing was written: the refused policy must not half-apply.
      expect(readLitellmCompression('omp')).toBe('gateway');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test('set moves a port, and refuses the values that cannot work', async () => {
  await withHome(async (home) => {
    await quietly(() => runLitellm(['init']));
    // A port nothing answers on, chosen at run time: a developer's own gateway on a fixed port
    // would make the status line read "up" and this assertion pass or fail by accident.
    const port = await freePort();
    const moved = await quietly(() => runLitellm(['set', 'litellmGatewayPort', String(port)]));
    expect(moved.code, moved.err.join('\n')).toBeUndefined();
    expect(stored(home).litellmGatewayPort).toBe(port);
    const status = await quietly(() => runLitellm(['status']));
    expect(status.out.join('\n')).toContain(`gateway down on 127.0.0.1:${port}`);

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
    expect(stored(home).litellmGatewayPort).toBe(port);

    const unknown = await quietly(() => runLitellm(['set', 'litellmWhatever', '1']));
    expect(unknown.err.join('\n')).toContain('unknown setting');
    expect(unknown.code).toBe(1);

    const config = await quietly(() => runLitellm(['set', 'litellmGatewayConfig', 'alt.yaml']));
    expect(stored(home).litellmGatewayConfig).toBe(path.resolve('alt.yaml'));
    expect(config.out.join('\n')).toContain(path.resolve('alt.yaml'));
  });
});
