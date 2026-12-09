import { expect, test } from 'vitest';
import { litellmRoleIds } from '../../extensions/shared/utils.ts';

test('only litellm providers inside modelRoles are named, with their role', () => {
  const config = `modelRoles:
  default: openai-codex/gpt-6.2-sol
  smol: openai-codex/gpt-6-luna
  judge: litellm/coding-gw
  tiny: openrouter/openrouter/free
other:
  litellm: ignored
`;
  expect(litellmRoleIds(config)).toEqual(['judge: litellm/coding-gw']);
});

test('a look-alike provider prefix and a commented role never count', () => {
  const config = `modelRoles:
  # slow: litellm/old
  slow: litellm_proxy/gw
  plan: LiteLLM/gw
  advisor: litellm/gw-2
`;
  expect(litellmRoleIds(config)).toEqual(['advisor: litellm/gw-2']);
});

test('a config without modelRoles names no role, and text after the block is not searched', () => {
  expect(litellmRoleIds('providers:\n  litellm: {}\n')).toEqual([]);
  expect(litellmRoleIds('modelRoles:\n  judge: codex/x\nproviders:\n  judge: litellm/x\n')).toEqual([]);
});

test('a trailing comment, a quoted value and a dotted role all still resolve', () => {
  const config = `modelRoles:   # who runs what
  default: 'litellm/gw'
  fast.model: "litellm/gw-2"   # the cheap one
  smol: openai-codex/x
`;
  expect(litellmRoleIds(config)).toEqual(['default: litellm/gw', 'fast.model: litellm/gw-2']);
});

test('a BOM and an inline map never turn an unreadable block into "no roles"', () => {
  // A Windows editor writes the BOM; matching column zero through it would report "none".
  expect(litellmRoleIds('\uFEFFmodelRoles:\n  default: litellm/gw\n')).toEqual(['default: litellm/gw']);
  // An inline map is a shape this reader cannot resolve, so doctor must say unknown.
  expect(litellmRoleIds('modelRoles: { default: litellm/gw }\n')).toBeNull();
});

test('a role whose model is a nested map is reported as unknown, not guessed', () => {
  // Guessing here would let doctor print a litellm role the session may never use.
  expect(litellmRoleIds('modelRoles:\n  default:\n    model: litellm/gw\n')).toBeNull();
});
