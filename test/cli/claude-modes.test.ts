// Guards the slash-command output: one line, no write path, and a combo label that admits a hand-set mode.
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, describe, expect, test} from 'vitest';
import {runModes} from '../../cli/modes.ts';
import {withHome} from '../helpers/env.ts';
import {saveHostDefaults, storedProfile} from '../../cli/profile.ts';

const savedHome = process.env.HOME;
const savedTersioHome = process.env.TERSIO_HOME;

afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedTersioHome === undefined) delete process.env.TERSIO_HOME;
  else process.env.TERSIO_HOME = savedTersioHome;
});

describe('Claude mode output', () => {
  test('a host override equal to the shared value is removed, not left stale', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-host-modes-'));
    process.env.HOME = home;
    process.env.TERSIO_HOME = path.join(home, '.tersio');
    mkdirSync(process.env.TERSIO_HOME, { recursive: true });
    const file = path.join(process.env.TERSIO_HOME, 'settings.json');
    writeFileSync(
      file,
      JSON.stringify({
        tokenfoldDefault: 'off',
        cavemanDefault: 'off',
        hosts: { claude: { tokenfoldDefault: 'on' } },
      }),
      'utf8',
    );
    const profile = await storedProfile('claude');
    expect(profile.tokenfoldDefault).toBe('on');
    await saveHostDefaults('claude', ['tokenfoldDefault'], { ...profile, tokenfoldDefault: 'off' }, { quiet: true });
    const stored = JSON.parse(readFileSync(file, 'utf8')) as {
      hosts?: Record<string, { tokenfoldDefault?: string }>;
    };
    expect(stored.hosts?.claude?.tokenfoldDefault).toBeUndefined();
    expect((await storedProfile('claude')).tokenfoldDefault).toBe('off');
  });

  test('one line, no [write], and a custom combo label', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-modes-'));
    process.env.HOME = home;
    process.env.TERSIO_HOME = path.join(home, '.tersio');
    mkdirSync(process.env.TERSIO_HOME, { recursive: true });
    writeFileSync(
      path.join(process.env.TERSIO_HOME, 'settings.json'),
      JSON.stringify({
        hosts: {
          claude: {
            comboDefault: 'lite',
            cavemanDefault: 'lite',
            rtkDefault: true,
            ponytailDefault: 'lite',
            pstackDefault: 'off',
            tokenfoldDefault: 'on',
          },
        },
      }),
      'utf8',
    );
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    };
    try {
      await runModes(['caveman', 'full', '--host', 'claude']);
    } finally {
      console.log = original;
    }
    expect(lines).toEqual([
      'Session defaults for claude saved: combo=custom (caveman=full · rtk=on · ponytail=lite · pstack=off · tokenfold=on) · codegraph=on · codegraph sync=live',
    ]);
  });
});

test('OMP tokenfold activation saves the session gateway default and warns about fallback coverage', async () => {
  await withHome(async (home) => {
    const dir = path.join(home, '.tersio');
    const file = path.join(dir, 'settings.json');
    mkdirSync(dir, { recursive: true });
    const before = JSON.stringify({
      tokenfoldDefault: 'off',
      hosts: { omp: { tokenfoldDefault: 'on' }, pi: { tokenfoldDefault: 'on' } },
    });
    writeFileSync(file, before);
    const oldLog = console.log;
    const oldError = console.error;
    const oldExitCode = process.exitCode;
    const oldXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(home, '.config');
    const lines: string[] = [];
    const errors: string[] = [];
    console.log = (...args: unknown[]) => lines.push(args.map(String).join(' '));
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '));
    try {
      process.exitCode = 0;
      await runModes(['tokenfold', 'on', '--host', 'omp']);
      expect(process.exitCode).toBe(0);
      const afterOn = JSON.parse(readFileSync(file, 'utf8'));
      expect(afterOn.tokenfoldDefault).toBe('off');
      expect(afterOn.hosts?.omp?.tokenfoldDefault).toBe('on');
      expect(afterOn.hosts?.pi?.tokenfoldDefault).toBe('on');
      expect(lines.at(-1)).toContain('session-only transport');
      expect(lines.at(-1)).toContain('discovery, prewarm, judgment, Vertex, and other unsupported APIs may bypass it');

      process.exitCode = 0;
      await runModes(['tokenfold', 'status', '--host', 'omp']);
      expect(lines.at(-1)).toContain('tokenfold=on');
      expect(lines.at(-1)).toContain('session-only transport');
      expect(lines.at(-1)).toContain('configured default only, not current session state');
      await runModes(['tokenfold', 'status', '--host', 'pi']);
      expect(lines.at(-1)).toContain('tokenfold=on');
      expect(lines.at(-1)).not.toContain('session-only transport');
      await runModes(['tokenfold', 'off', '--host', 'omp']);
      const afterOff = JSON.parse(readFileSync(file, 'utf8'));
      expect(afterOff.tokenfoldDefault).toBe('off');
      expect(afterOff.hosts?.pi?.tokenfoldDefault).toBe('on');
      expect(afterOff.hosts?.omp?.tokenfoldDefault).not.toBe('on');

      await runModes(['tokenfold', 'on']);
      expect(process.exitCode).toBe(0);
      expect(JSON.parse(readFileSync(file, 'utf8')).tokenfoldDefault).toBe('on');
      expect(lines.at(-1)).toContain('session-only transport');
      expect(lines.at(-1)).toContain('configured default only, not current session state');
      expect(lines.at(-1)).toContain('discovery, prewarm, judgment, Vertex, and other unsupported APIs may bypass it');
      await runModes(['tokenfold', 'status', '--host', 'omp']);
      expect(lines.at(-1)).toContain('tokenfold=on');
      expect(lines.at(-1)).toContain('configured default only, not current session state');
      expect(lines.at(-1)).toContain('session-only transport');
    } finally {
      console.log = oldLog;
      console.error = oldError;
      if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = oldXdg;
      process.exitCode = oldExitCode;
    }
  });
});
test('CodeGraph mode reaches every host that can reach it, including Claude Code', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-codegraph-hosts-'));
  process.env.HOME = home;
  const tersioHome = path.join(home, '.tersio');
  process.env.TERSIO_HOME = tersioHome;
  const settingsFile = path.join(tersioHome, 'settings.json');
  const oldLog = console.log;
  const oldError = console.error;
  const oldExitCode = process.exitCode;
  const errors: string[] = [];
  console.log = () => {};
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '));
  try {
    mkdirSync(tersioHome, { recursive: true });
    for (const host of ['omp', 'pi', 'pig', 'opencode']) {
      writeFileSync(settingsFile, '{}', 'utf8');
      process.exitCode = 0;
      await runModes(['codegraph', 'off', '--host', host]);
      expect(process.exitCode).toBe(0);
      expect(JSON.parse(readFileSync(settingsFile, 'utf8'))).toMatchObject({
        hosts: { [host]: { codegraphDefault: 'off' } },
      });
    }
    // DSH reaches CodeGraph through the Tersio MCP tool its bundle mounts.
    writeFileSync(settingsFile, '{}', 'utf8');
    process.exitCode = 0;
    await runModes(['codegraph', 'on', '--host', 'dsh']);
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(settingsFile, 'utf8'))).toMatchObject({
      hosts: { dsh: { codegraphDefault: 'on' } },
    });
    // Claude Code reaches CodeGraph through the Tersio MCP tool its plugin bundle mounts.
    writeFileSync(settingsFile, '{}', 'utf8');
    process.exitCode = 0;
    await runModes(['codegraph', 'on', '--host', 'claude']);
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(settingsFile, 'utf8'))).toMatchObject({
      hosts: { claude: { codegraphDefault: 'on' } },
    });

    // Codex loads no extension, but its edit-sync hook rides the flag, so the mode reaches it.
    writeFileSync(settingsFile, '{}', 'utf8');
    process.exitCode = 0;
    await runModes(['codegraph', 'on', '--host', 'codex']);
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(settingsFile, 'utf8'))).toMatchObject({
      hosts: { codex: { codegraphDefault: 'on' } },
    });
  } finally {
    console.log = oldLog;
    console.error = oldError;
    process.exitCode = oldExitCode;
    rmSync(home, { recursive: true, force: true });
  }
});
