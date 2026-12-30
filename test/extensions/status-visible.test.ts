import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, expect, test} from 'vitest';
import comboToggleExtension from '../../extensions/combo/index.ts';
import tersioCommandsExtension from '../../extensions/commands/index.ts';
import {readStatusVisible, saveStatusVisible} from '../../extensions/shared/plugin-settings.ts';
import {resetSharedComboState} from '../../extensions/shared/session-state.ts';
import {announceStatus, bindStatusHost} from '../../extensions/shared/status.ts';
import type {ExtensionApi, ExtensionCtx, SessionEntry} from '../../extensions/shared/types.ts';

let home: string;
const prev = process.env.TERSIO_HOME;
beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'tersio-status-'));
  process.env.TERSIO_HOME = home;
});
afterEach(() => {
  resetSharedComboState();
  if (prev === undefined) delete process.env.TERSIO_HOME;
  else process.env.TERSIO_HOME = prev;
  rmSync(home, { recursive: true, force: true });
});

test('status shows by default, hides per host, and repaints when shown again', () => {
  const calls: Array<string | undefined> = [];
  const ctx = { ui: { setStatus: (_k: string, v: string | undefined) => calls.push(v) } } as unknown as ExtensionCtx;
  bindStatusHost('omp');
  expect(readStatusVisible('omp')).toBe(true);
  announceStatus(ctx);
  expect(calls.at(-1)).toContain('OFF');

  expect(saveStatusVisible('omp', false)).toBe(true);
  expect(readStatusVisible('omp')).toBe(false);
  expect(readStatusVisible('pi')).toBe(true);
  announceStatus(ctx);
  expect(calls.at(-1)).toBeUndefined();

  saveStatusVisible('omp', true);
  announceStatus(ctx);
  expect(calls.at(-1)).toContain('OFF');
});

test('/tersio status off|on|toggle writes this host only and moves the footer line', async () => {
  const commands = new Map<string, (args: string, ctx: ExtensionCtx) => Promise<void> | void>();
  const pi = {
    hostId: 'omp',
    registerCommand: (name: string, def: { handler: (args: string, ctx: ExtensionCtx) => Promise<void> | void }) =>
      commands.set(name, def.handler),
    on() {},
  } as unknown as ExtensionApi;
  const calls: Array<string | undefined> = [];
  const ctx = {
    ui: { setStatus: (_k: string, v: string | undefined) => calls.push(v), notify() {} },
  } as unknown as ExtensionCtx;
  tersioCommandsExtension(pi);
  const run = commands.get('tersio')!;

  await run('status off', ctx);
  expect(readStatusVisible('omp')).toBe(false);
  expect(readStatusVisible('pi')).toBe(true);
  expect(calls.at(-1)).toBeUndefined();

  await run('status toggle', ctx);
  expect(readStatusVisible('omp')).toBe(true);
  expect(calls.at(-1)).toContain('OFF');

  await run('status off', ctx);
  await run('status on', ctx);
  expect(readStatusVisible('omp')).toBe(true);
});

test('/combo status and bare /combo report modes while the footer stays hidden', async () => {
  resetSharedComboState();
  expect(saveStatusVisible('omp', false)).toBe(true);
  const entries: SessionEntry[] = [
    { type: 'custom', customType: 'combo-level', data: { level: 'max' } },
    { type: 'custom', customType: 'pstack-mode', data: { mode: 'on' } },
  ];
  const commands = new Map<string, (args: string, ctx: ExtensionCtx) => Promise<void>>();
  const pi = {
    hostId: 'omp',
    registerCommand: (name: string, def: { handler: (args: string, ctx: ExtensionCtx) => Promise<void> }) =>
      commands.set(name, def.handler),
    on() {},
  } as unknown as ExtensionApi;
  const footer = new Map<string, string | undefined>([['tersio', 'stale']]);
  const notices: Array<{ message: string; level: string | undefined }> = [];
  const ctx = {
    hasUI: true,
    sessionManager: { getBranch: () => entries },
    ui: {
      setStatus: (name: string, value: string | undefined) => footer.set(name, value),
      notify: (message: string, level: string | undefined) => notices.push({ message, level }),
    },
  } as unknown as ExtensionCtx;
  comboToggleExtension(pi);
  const run = commands.get('combo')!;
  const expected =
    '🧩 MAX | 🪨 caveman:ULTRA | 🗜️ rtk:ON | 🍃 tokenfold:OFF | 🧠 ponytail:ULTRA | 🥔 pstack:ON | 🕸️ codegraph:OFF';

  for (const [index, arg] of ['status', ''].entries()) {
    await run(arg, ctx);
    expect(notices).toHaveLength(index + 1);
    expect(notices.at(-1)).toEqual({ message: expected, level: 'info' });
    expect(footer.get('tersio')).toBeUndefined();
  }
});

test('a settings file that does not parse is left as is and the save reports failure', () => {
  const file = path.join(home, 'settings.json');
  const broken = '{\n  "retentionDays": 7,\n}\n';
  writeFileSync(file, broken, 'utf8');
  expect(saveStatusVisible('omp', false)).toBe(false);
  expect(readFileSync(file, 'utf8')).toBe(broken);
});
