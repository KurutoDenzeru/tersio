import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { SessionGateway, SessionGatewayResult } from '../../extensions/shared/headroom-session-gateway.ts';
import {
  acquireSessionGateway,
  closeSessionDashboard,
  openSessionDashboard,
  releaseSessionGateway,
  resetSessionGatewayPool,
} from '../../extensions/shared/headroom-gateway-pool.ts';
import { withResolvers } from '../../extensions/shared/utils.ts';

const start = vi.hoisted(() => vi.fn<(options: unknown) => Promise<unknown>>());
vi.mock('../../extensions/shared/headroom-session-gateway.ts', () => ({ startSessionGateway: start }));


function fakeGateway(childPid: number, close: () => Promise<void> = async () => {}) {
  let alive = true;
  const gateway: SessionGateway = {
    childPid,
    compress: vi.fn<SessionGateway['compress']>(),
    alive: () => alive,
    openDashboard: vi.fn<() => Promise<string | undefined>>(async () => undefined),
    closeDashboard: vi.fn<() => Promise<void>>(async () => {}),
    close: vi.fn<() => Promise<void>>(async () => {
      await close();
    }),
  };
  return { gateway, kill: () => (alive = false) };
}

const started = (gateway: SessionGateway): SessionGatewayResult => ({ ok: true, detail: 'started', gateway });
const options = { bin: 'headroom' };

beforeEach(() => {
  start.mockReset();
  resetSessionGatewayPool();
});
afterEach(resetSessionGatewayPool);

test('callers that find a dead child share one replacement, not one each', async () => {
  const first = fakeGateway(1);
  const second = fakeGateway(2);
  start.mockResolvedValueOnce(started(first.gateway)).mockResolvedValueOnce(started(second.gateway));
  const a = {};
  await acquireSessionGateway(options, a);
  first.kill();

  const holders = [{}, {}, {}];
  const results = await Promise.all(holders.map((holder) => acquireSessionGateway(options, holder)));

  expect(start).toHaveBeenCalledTimes(2);
  expect(first.gateway.close).toHaveBeenCalledTimes(1);
  expect(results.map((result) => result.gateway)).toEqual([second.gateway, second.gateway, second.gateway]);
});

test('an acquire waits for the pooled child to finish closing before it starts another', async () => {
  const closing = withResolvers<void>();
  const first = fakeGateway(1, () => closing.promise);
  const second = fakeGateway(2);
  start.mockResolvedValueOnce(started(first.gateway)).mockResolvedValueOnce(started(second.gateway));
  const holder = {};
  await acquireSessionGateway(options, holder);

  const released = releaseSessionGateway(first.gateway, holder);
  const next = acquireSessionGateway(options, {});
  // Let every promise the pool already holds settle: a racing start would have run by now.
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  expect(start, 'the old child still holds its port').toHaveBeenCalledTimes(1);

  closing.resolve();
  await released;
  expect((await next).gateway).toBe(second.gateway);
  expect(start).toHaveBeenCalledTimes(2);
});

test('a reset forgets a start in flight, so it never lands in the pool', async () => {
  const slow = withResolvers<SessionGatewayResult>();
  const stale = fakeGateway(1);
  const fresh = fakeGateway(2);
  start.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(started(fresh.gateway));
  const pending = acquireSessionGateway(options, {});
  resetSessionGatewayPool();

  slow.resolve(started(stale.gateway));
  await pending;
  const later = await acquireSessionGateway(options, {});

  expect(later.gateway).toBe(fresh.gateway);
  expect(start).toHaveBeenCalledTimes(2);
});

test('one session turning the dashboard off or leaving does not take it from a sibling that still holds the gateway', async () => {
  const { gateway } = fakeGateway(1);
  start.mockResolvedValueOnce(started(gateway));
  const first = {};
  const second = {};
  await acquireSessionGateway(options, first);
  await acquireSessionGateway(options, second);

  await closeSessionDashboard(gateway, first);
  expect(gateway.closeDashboard).not.toHaveBeenCalled();

  await openSessionDashboard(gateway, first);
  await releaseSessionGateway(gateway, first);
  expect(gateway.closeDashboard).not.toHaveBeenCalled();
  expect(gateway.close).not.toHaveBeenCalled();

  await closeSessionDashboard(gateway, second);
  expect(gateway.closeDashboard).toHaveBeenCalledTimes(1);

  await releaseSessionGateway(gateway, second);
  expect(gateway.close).toHaveBeenCalledTimes(1);
});

test('a sibling that opens the dashboard after every holder closed it gets it back', async () => {
  const { gateway } = fakeGateway(1);
  start.mockResolvedValueOnce(started(gateway));
  const first = {};
  await acquireSessionGateway(options, first);
  await closeSessionDashboard(gateway, first);
  expect(gateway.closeDashboard).toHaveBeenCalledTimes(1);

  await acquireSessionGateway(options, {});
  expect(gateway.openDashboard).toHaveBeenCalled();
});
