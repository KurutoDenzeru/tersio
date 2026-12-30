import { expect, test, vi } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { withHome } from '../helpers/env.ts';
import { ensurePonytailConfigValue, readPluginsPackage } from '../../cli/common.ts';
import {
  configEntries,
  defaultProfile,
  saveHostDefaults,
  storedProfileSync,
  writePluginSettings,
} from '../../cli/profile.ts';

function store(home: string, settings: unknown): string {
  const dir = path.join(home, '.tersio');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'settings.json');
  writeFileSync(file, JSON.stringify(settings), 'utf8');
  return file;
}
const row = (host: 'omp' | 'pi' | 'pig', key: string) => configEntries(host).find((entry) => entry.key === key);

test("the shared store names each value's source, and inherit clears an override", async () => {
  await withHome(async (home) => {
    const file = store(home, {
      comboDefault: 'balanced',
      cavemanDefault: 'full',
      hosts: { omp: { comboDefault: 'lite' }, pi: { comboDefault: 'inherit' }, pig: { cavemanDefault: 'nonsense' } },
    });
    expect(row('omp', 'comboDefault')).toMatchObject({ value: 'lite', source: 'override' });
    expect(row('omp', 'cavemanDefault')).toMatchObject({ value: 'full', source: 'inherited' });
    expect(row('pi', 'comboDefault'), 'explicit inherit reads the shared store').toMatchObject({
      value: 'balanced',
      source: 'inherited',
    });
    expect(row('pig', 'cavemanDefault'), 'an invalid value never reads as a real choice').toMatchObject({
      value: 'full',
      source: 'invalid',
    });

    await saveHostDefaults(
      'omp',
      ['comboDefault'],
      { ...defaultProfile(), comboDefault: 'inherit' },
      { dryRun: false, quiet: true, verbose: false },
    );
    expect(
      (JSON.parse(readFileSync(file, 'utf8')) as { hosts?: Record<string, Record<string, unknown>> }).hosts?.omp
        ?.comboDefault,
    ).toBeUndefined();
    expect(row('omp', 'comboDefault')?.source).toBe('inherited');

    vi.stubEnv('XDG_CONFIG_HOME', path.join(home, '.config'));
    await writePluginSettings(
      { ...defaultProfile(), comboDefault: 'inherit' },
      ['comboDefault'],
      { dryRun: false, quiet: true, verbose: false },
    );
    vi.unstubAllEnvs();
    expect(
      (JSON.parse(readFileSync(file, 'utf8')) as { comboDefault?: string }).comboDefault,
      'the shared store never holds inherit',
    ).toBe('balanced');
  });
});

test('a malformed plugins package.json is refused', async () => {
  await withHome(async (home) => {
    const file = path.join(home, 'package.json');
    const fresh = { name: 'omp-plugins', private: true, dependencies: {} };
    expect(await readPluginsPackage(file)).toEqual(fresh);
    writeFileSync(file, '', 'utf8');
    expect(await readPluginsPackage(file)).toEqual(fresh);
    writeFileSync(file, '{"dependencies":{"a":"1",}}', 'utf8');
    await expect(readPluginsPackage(file)).rejects.toThrow(/is not a JSON object/);
  });
});

test('a malformed Ponytail config is left untouched', async () => {
  await withHome(async (home) => {
    vi.stubEnv('XDG_CONFIG_HOME', path.join(home, '.config'));
    const file = path.join(home, '.config', 'ponytail', 'config.json');
    mkdirSync(path.dirname(file), { recursive: true });
    const broken = '{"defaultMode":"full",}';
    writeFileSync(file, broken, 'utf8');
    try {
      await expect(ensurePonytailConfigValue('hideStatus', true)).rejects.toThrow(/is not a JSON object/);
      expect(readFileSync(file, 'utf8')).toBe(broken);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

test('a malformed settings file is refused, not replaced', async () => {
  await withHome(async (home) => {
    vi.stubEnv('XDG_CONFIG_HOME', path.join(home, '.config'));
    const file = store(home, {});
    const broken = '{"cavemanDefault":"full",}';
    writeFileSync(file, broken, 'utf8');
    try {
      await expect(writePluginSettings(defaultProfile(), ['accent'], { quiet: true })).rejects.toThrow(
        /is not a JSON object/,
      );
      await expect(saveHostDefaults('pi', ['cavemanDefault'], defaultProfile(), { quiet: true })).rejects.toThrow(
        /is not a JSON object/,
      );
      expect(readFileSync(file, 'utf8')).toBe(broken);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

test('a stale profile writes only its changed keys', async () => {
  await withHome(async (home) => {
    vi.stubEnv('XDG_CONFIG_HOME', path.join(home, '.config'));
    const file = store(home, { retentionDays: 30, cavemanDefault: 'lite' });
    const snapshot = storedProfileSync();
    const newer = { retentionDays: 0, cavemanDefault: 'ultra', hosts: { pi: { rtkDefault: true } } };
    writeFileSync(file, JSON.stringify(newer), 'utf8');
    try {
      await writePluginSettings({ ...snapshot, accent: 'rose' }, ['accent'], { quiet: true });
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ ...newer, accent: 'rose', comboSetupComplete: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

test('saving another field preserves a matching explicit host override', async () => {
  await withHome(async (home) => {
    const file = store(home, { tokenfoldDefault: 'on', hosts: { omp: { tokenfoldDefault: 'on' } } });
    await saveHostDefaults(
      'omp',
      ['comboDefault'],
      { ...defaultProfile(), comboDefault: 'lite' },
      { dryRun: false, quiet: true, verbose: false },
    );
    const saved = JSON.parse(readFileSync(file, 'utf8')) as {
      tokenfoldDefault: string;
      hosts: { omp: { tokenfoldDefault: string } };
    };
    expect(saved.hosts.omp.tokenfoldDefault).toBe('on');
    saved.tokenfoldDefault = 'off';
    writeFileSync(file, JSON.stringify(saved), 'utf8');
    expect(row('omp', 'tokenfoldDefault')).toMatchObject({ value: 'on', source: 'override' });
  });
});
