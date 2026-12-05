import { expect, test } from 'vitest';
import { editOpencodePlugins } from '../../cli/opencode-config.ts';

test.each(['', ' \n\t', '// keep\n'])('repair registers a plugin in blank JSONC: %j', (raw) => {
  const next = editOpencodePlugins(raw, () => false, '/plugins/tersio');
  expect(next).toContain('"/plugins/tersio"');
  if (raw.includes('// keep')) expect(next).toContain('// keep');
});

test('repair keeps object plugins and comments while replacing RTK', () => {
  const raw = '{"plugins":["rtk", /* keep */ {"name":"other","options":{"values":[1,2]}}, ["configured", {"enabled":true}], "third",]}';
  const next = editOpencodePlugins(raw, (entry) => entry === 'rtk', '/plugins/tersio');
  expect(next).toContain('/* keep */');
  expect(next).toContain('{"name":"other","options":{"values":[1,2]}}');
  expect(next).toContain('["configured", {"enabled":true}]');
  expect(next).toContain('"third"');
  expect(next).toContain('"/plugins/tersio"');
  expect(next).not.toContain('"rtk"');
});
