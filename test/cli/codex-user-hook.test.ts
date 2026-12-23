import { expect, test } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CODEX_HOOK_MARKER, ensureCodexUserHook, removeCodexUserHook } from '../../extensions/shared/codex-plugin.ts';

const command = `"node" "tersio.js" ${CODEX_HOOK_MARKER}`;

function withHooksFile(fn: (file: string) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tersio-codex-hooks-'));
  try {
    fn(path.join(dir, 'hooks.json'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const commandsIn = (file: string): string[] => {
  const data = JSON.parse(readFileSync(file, 'utf8')) as {
    hooks?: { UserPromptSubmit?: Array<{ hooks: Array<{ command: string }> }> };
  };
  return (data.hooks?.UserPromptSubmit ?? []).flatMap((group) => group.hooks.map((hook) => hook.command));
};

test('a malformed hooks file is left untouched', () => {
  withHooksFile((file) => {
    expect(ensureCodexUserHook(command, file).ok).toBe(true);
    expect(existsSync(file)).toBe(true);
    const broken = '{"hooks":{},}';
    writeFileSync(file, broken, 'utf8');
    expect(ensureCodexUserHook(command, file).ok).toBe(false);
    expect(removeCodexUserHook(file).ok).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(broken);
  });
});

test('only the Tersio entry leaves a shared group', () => {
  withHooksFile((file) => {
    const shared = [
      { type: 'command', command: 'rtk hook codex' },
      { type: 'command', command: `"old" ${CODEX_HOOK_MARKER}` },
    ];
    writeFileSync(file, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: shared }] } }), 'utf8');

    expect(ensureCodexUserHook(command, file)).toMatchObject({ ok: true, changed: true });
    expect(commandsIn(file)).toEqual(['rtk hook codex', command]);
    expect(ensureCodexUserHook(command, file)).toMatchObject({ ok: true, changed: false });

    expect(removeCodexUserHook(file)).toMatchObject({ ok: true, changed: true });
    expect(commandsIn(file)).toEqual(['rtk hook codex']);
  });
});
