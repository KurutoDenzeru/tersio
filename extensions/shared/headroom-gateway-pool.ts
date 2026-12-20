// One Headroom session child per OMP process. OMP runs a subagent in the same process and loads the extension again for it, so
// each session used to start its own ~500 MB Python child and a second dashboard listener (8787 plus the 8790 fallback).
// Sessions now share the child and hold it by count; the last one to release closes it. The dashboard is shared too, so it
// stays open while any holder wants it.
import { startSessionGateway } from './headroom-session-gateway.ts';
import type { SessionGateway, SessionGatewayOptions, SessionGatewayResult } from './headroom-session-gateway.ts';

interface Entry {
  gateway: SessionGateway;
  /** Every session holding the child. */
  holders: Set<object>;
  /** The holders that want the dashboard open; it closes when the last one drops out. */
  dashboard: Set<object>;
}

interface Pool {
  entry?: Entry;
  starting?: Promise<SessionGatewayResult>;
  /** A pooled gateway still stopping: its port and dashboard listener are not free yet. */
  closing?: Promise<void>;
  /** Bumped by a reset, so a start begun before it never lands in the pool. */
  generation: number;
}

// A symbol on globalThis, so every copy of this module a host loads sees the same pool.
const POOL_KEY = Symbol.for('tersio/headroom-session-gateway-pool');

function pool(): Pool {
  const holder = globalThis as Record<symbol, Pool | undefined>;
  return (holder[POOL_KEY] ??= { generation: 0 });
}

/** Closes a pooled gateway while acquires wait for it; the caller still sees the close's own outcome. */
async function closePooled(state: Pool, gateway: SessionGateway): Promise<void> {
  const closing = gateway.close();
  const tracked: Promise<void> = Promise.resolve(closing)
    .catch(() => { })
    .finally(() => {
      if (state.closing === tracked) state.closing = undefined;
    });
  state.closing = tracked;
  await closing;
}

/**
 * The shared gateway with one more hold on it for `holder`, started first when none is alive. A failed start is not pooled.
 * The dashboard stays open for as long as this holder, or any other, wants it.
 */
export async function acquireSessionGateway(
  options: SessionGatewayOptions,
  holder: object,
): Promise<SessionGatewayResult> {
  const state = pool();
  // Every wait is followed by a fresh read: whatever another caller did meanwhile decides whether this one starts or shares.
  for (;;) {
    if (state.starting) {
      await state.starting.catch(() => { });
    } else if (state.closing) {
      await state.closing;
    } else if (state.entry?.gateway.alive?.() === false) {
      const dead = state.entry.gateway;
      state.entry = undefined;
      void closePooled(state, dead).catch(() => { });
    } else {
      break;
    }
  }
  if (state.entry) {
    state.entry.holders.add(holder);
    state.entry.dashboard.add(holder);
    const gateway = state.entry.gateway;
    // Every other holder may have turned the dashboard off; opening an open one is a no-op.
    const warning = await gateway.openDashboard?.();
    return {
      ok: true,
      detail: `shared session compression (Headroom child ${gateway.childPid})`,
      gateway,
      warning,
    };
  }
  const generation = state.generation;
  const starting: Promise<SessionGatewayResult> = startSessionGateway(options)
    .then((result) => {
      if (result.ok && result.gateway && state.generation === generation) {
        state.entry = { gateway: result.gateway, holders: new Set([holder]), dashboard: new Set([holder]) };
      }
      return result;
    })
    .finally(() => {
      if (state.starting === starting) state.starting = undefined;
    });
  state.starting = starting;
  return starting;
}

/** Opens the shared dashboard for `holder`; the warning is set when its port is taken. */
export async function openSessionDashboard(gateway: SessionGateway, holder: object): Promise<string | undefined> {
  const entry = pool().entry;
  if (entry?.gateway === gateway) entry.dashboard.add(holder);
  return gateway.openDashboard?.();
}

/** Takes `holder` out of the dashboard's users; the listener closes with the last one. */
export async function closeSessionDashboard(gateway: SessionGateway, holder: object): Promise<void> {
  const entry = pool().entry;
  if (entry?.gateway === gateway) {
    entry.dashboard.delete(holder);
    if (entry.dashboard.size > 0) return;
  }
  await gateway.closeDashboard?.();
}

/** Drops one hold. The child closes with the last one, or at once when the gateway is no longer the pooled one. */
export async function releaseSessionGateway(gateway: SessionGateway, holder: object): Promise<void> {
  const state = pool();
  const entry = state.entry;
  if (entry?.gateway === gateway) {
    entry.holders.delete(holder);
    entry.dashboard.delete(holder);
    if (entry.holders.size > 0) {
      if (entry.dashboard.size === 0) await gateway.closeDashboard?.();
      return;
    }
    state.entry = undefined;
    await closePooled(state, gateway);
    return;
  }
  await gateway.close();
}

/** Test seam: forget the pooled gateway and any start or close in flight, without closing anything. */
export function resetSessionGatewayPool(): void {
  const state = pool();
  state.generation += 1;
  state.entry = undefined;
  state.starting = undefined;
  state.closing = undefined;
}
