// The route-switch announcements: plain sentences, one per flip kind.
import { expect, test } from 'vitest';

import { routeNotice } from '../../dashboard/app/src/components/agents/how-to-node-ui.tsx';

const DURABLE = { label: 'Claude Code', durable: true };

test('a durable flip announces the built-in integration, not the command', () => {
  expect(routeNotice(DURABLE, 'claude', true)).toEqual({
    title: 'Claude Code has tokenfold built in now.',
    desc: 'It stays on across restarts.',
  });
  expect(routeNotice(DURABLE, 'claude', false)).toEqual({
    title: 'Claude Code no longer has tokenfold built in.',
    desc: 'Its integration is undone.',
  });
});

test('a plain route flip speaks of the launch, and an unknown agent falls back to its id', () => {
  expect(routeNotice({ label: 'Aider', durable: false }, 'aider', true)).toEqual({
    title: 'Aider starts through tokenfold now.',
    desc: 'Its next session picks it up.',
  });
  expect(routeNotice(undefined, 'goose', false)).toEqual({
    title: 'goose no longer starts through tokenfold.',
    desc: 'It launches the way it did before.',
  });
});
