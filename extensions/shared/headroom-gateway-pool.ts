// One Headroom session child per OMP process. OMP runs a subagent in the same process and loads the extension again for it, so
// each session used to start its own ~500 MB Python child and a second dashboard listener (8787 plus the 8790 fallback).
// Sessions now share the child and hold it by count; the last one to release closes it.
import { startSessionGateway } from './headroom-session-gateway.ts';
import type { SessionGateway, SessionGatewayOptions, SessionGatewayResult } from './headroom-session-gateway.ts';

interface Pool {
  entry?: { gateway: SessionGateway; holds: number };
  starting?: Promise<SessionGatewayResult>;
}

// A symbol on globalThis, so every copy of this module a host loads sees the same pool.
const POOL_KEY = Symbol.for('tersio/headroom-session-gateway-pool');

function pool(): Pool {
  const holder = globalThis as Record<symbol, Pool | undefined>;
  return (holder[POOL_KEY] ??= {});
}

/** The shared gateway with one more hold on it, started first when none is alive. A failed start is not pooled. */
export async function acquireSessionGateway(options: SessionGatewayOptions): Promise<SessionGatewayResult> {
  const state = pool();
  // A start in flight is awaited, then everything is re-read: its outcome decides whether this caller starts or shares.
  while (state.starting) await state.starting.catch(() => { });
  if (state.entry?.gateway.alive?.() === false) {
    const dead = state.entry.gateway;
    state.entry = undefined;
    await dead.close().catch(() => { });
  }
  if (state.entry) {
    state.entry.holds += 1;
    return {
      ok: true,
      detail: `shared session compression (Headroom child ${state.entry.gateway.childPid})`,
      gateway: state.entry.gateway,
    };
  }
  const starting = startSessionGateway(options)
    .then((result) => {
      if (result.ok && result.gateway) state.entry = { gateway: result.gateway, holds: 1 };
      return result;
    })
    .finally(() => {
      state.starting = undefined;
    });
  state.starting = starting;
  return starting;
}

/** Drops one hold. The child closes with the last one, or at once when the gateway is no longer the pooled one. */
export async function releaseSessionGateway(gateway: SessionGateway): Promise<void> {
  const state = pool();
  if (state.entry?.gateway === gateway) {
    state.entry.holds -= 1;
    if (state.entry.holds > 0) return;
    state.entry = undefined;
  }
  await gateway.close();
}

/** Test seam: forget the pooled gateway without closing it. */
export function resetSessionGatewayPool(): void {
  const state = pool();
  state.entry = undefined;
  state.starting = undefined;
}
