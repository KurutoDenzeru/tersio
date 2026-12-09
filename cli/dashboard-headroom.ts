// Headroom routes: install the binary, start its proxy, and point an agent at it for good. One
// action per agent — no per-session wrap, no ledger of which tool was wrapped when.

import type http from 'node:http';
import net from 'node:net';
import { hostCap } from '../extensions/shared/host-caps.ts';
import {
  headroomHostDurable,
  headroomProxyPort,
  headroomProxyUrl,
  ompDashboardPort,
  type HeadroomUpstreams,
} from '../extensions/shared/headroom-proxy.ts';
import { describeHeadroomRoute, readHeadroomRoute } from '../extensions/shared/headroom-routing.ts';
import {
  headroomRestartConflict,
  headroomRoutePreflight,
  headroomRouteUpstreams,
  routeHostOff,
  routeHostOn,
} from '../extensions/shared/headroom-routes.ts';
import { liveHeadroomUpstreams } from '../extensions/shared/headroom-runtime.ts';
import { readHeadroomReport } from '../extensions/shared/agent-stats.ts';
import { detectHosts } from './hosts.ts';
import { codexPresent, resolveHeadroomBinary, resolveHostBinary } from '../extensions/shared/utils.ts';
import { readLitellmCompression } from '../extensions/shared/plugin-settings.ts';
import { gatewayStatus, litellmGatewaySettings } from '../extensions/shared/litellm-runtime.ts';

export interface HeadroomRouteCtx {
  json: (res: Pick<http.ServerResponse, 'writeHead' | 'end'>, code: number, body: unknown) => void;
  bodyOf: (req: http.IncomingMessage) => Promise<Record<string, unknown>>;
  spawnHeadroomInstall: () => boolean;
  headroomInstallState: () => { startedAt: number; code: number | null; error: string | null };
  ensureRuntime: (bin: string, upstreams?: HeadroomUpstreams) => Promise<{ ok: boolean; detail: string }>;
}

/** True when the route was answered. */
/** A TCP listener on loopback, so a configured port is never reported as a live dashboard. */
async function portAnswers(port: number, budgetMs = 300): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const socket = net.connect({ port, host: '127.0.0.1' });
  const done = (answer: boolean): void => {
    socket.destroy();
    resolve(answer);
  };
  socket.setTimeout(budgetMs, () => done(false));
  socket.once('connect', () => done(true));
  socket.once('error', () => done(false));
  return promise;
}

export async function handleHeadroomRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: HeadroomRouteCtx,
): Promise<boolean> {
  if (req.url === '/api/headroom/install' && req.method === 'GET') {
    ctx.json(res, 200, { ok: true, present: resolveHeadroomBinary() !== null, ...ctx.headroomInstallState() });
    return true;
  }
  // The Tools page reads this after its ledger rows, so a slow savings CLI never holds the table.
  if (req.url === '/api/headroom/gain' && req.method === 'GET') {
    ctx.json(res, 200, { ok: true, headroom: await readHeadroomReport() });
    return true;
  }
  if (req.url === '/api/headroom/install' && req.method === 'POST') {
    if (resolveHeadroomBinary()) {
      ctx.json(res, 200, { ok: true, present: true });
      return true;
    }
    if (!ctx.spawnHeadroomInstall()) {
      ctx.json(res, 500, { ok: false, error: 'cannot start the install here — run: pip install "headroom-ai[all]"' });
      return true;
    }
    ctx.json(res, 202, { ok: true, pending: true });
    return true;
  }
  // The Tools page and the drawer can start headroom's own runtime; a switch alone cannot.
  if (req.url === '/api/headroom/runtime' && req.method === 'POST') {
    const bin = resolveHeadroomBinary();
    if (!bin) {
      ctx.json(res, 400, { ok: false, error: 'headroom is not installed' });
      return true;
    }
    try {
      const conflict = headroomRestartConflict('dashboard', {}, liveHeadroomUpstreams());
      if (conflict) {
        ctx.json(res, 409, { ok: false, error: conflict });
        return true;
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      ctx.json(res, 409, { ok: false, error: `Headroom routes could not be inspected: ${detail}` });
      return true;
    }
    ctx.json(res, 200, await ctx.ensureRuntime(bin));
    return true;
  }
  // Every Tersio agent, with the one fact a reader needs: does its traffic reach the proxy.
  if (req.url === '/api/headroom/route' && req.method === 'GET') {
    const bin = resolveHeadroomBinary();
    const targets = detectHosts()
      .filter((host) => hostCap(host.id)?.headroom === true)
      .map((host) => {
        const route = readHeadroomRoute(host.id);
        return {
          name: host.id,
          label: host.label,
          agentInstalled: host.installed,
          agentPresent: host.id === 'codex' ? codexPresent() : resolveHostBinary(host.bin) !== null,
          routed: route.routed,
          durable: headroomHostDurable(host.id),
          detail: describeHeadroomRoute(route),
        };
      });
    // The port travels with the route list: one line states where agents point and where the
    // OMP session bridge answers when the durable proxy holds the shared port.
    // The yield port is a configuration, not a fact: the OMP session bridge only exists while a
    // session runs, so it is reported only when something actually answers there.
    const bridgePort = ompDashboardPort(headroomProxyPort());
    const bridgeUp = await portAnswers(bridgePort);
    // LiteLLM ownership is reported next to the route: policy always, liveness only when the
    // user enabled the managed stack (a probe to a stopped gateway buys nothing).
    const litellmSettings = litellmGatewaySettings();
    const litellm = {
      policy: readLitellmCompression('omp'),
      enabled: litellmSettings.enabled,
      gatewayUp: null as boolean | null,
      compressorUp: null as boolean | null,
    };
    if (litellmSettings.enabled) {
      const status = await gatewayStatus();
      litellm.gatewayUp = status.gatewayUp;
      litellm.compressorUp = status.compressorUp;
    }
    ctx.json(res, 200, {
      ok: bin !== null,
      endpoint: headroomProxyUrl(),
      port: headroomProxyPort(),
      sessionBridgePort: bridgeUp ? bridgePort : null,
      targets,
      litellm,
    });
    return true;
  }
  if (req.url === '/api/headroom/route' && req.method === 'POST') {
    const body = await ctx.bodyOf(req);
    const name = String(body.name ?? '');
    const cap = hostCap(name);
    if (!cap?.headroom) {
      ctx.json(res, 400, { ok: false, error: 'unknown agent' });
      return true;
    }
    if (body.on === false) {
      const removed = await routeHostOff(name).catch((error: unknown) => ({
        ok: false,
        detail: `${name}: Headroom route could not be restored: ${error instanceof Error ? error.message : String(error)}`,
      }));
      // Other OMP profiles share this proxy even when the current profile was just restored.
      ctx.json(res, 200, removed.ok
        ? { ok: true, detail: `${removed.detail}; the shared proxy was not stopped` }
        : { ok: false, error: removed.detail });
      return true;
    }
    const bin = resolveHeadroomBinary();
    if (!bin) {
      ctx.json(res, 400, { ok: false, error: 'headroom is not installed' });
      return true;
    }
    // A route points the agent at the proxy, so the proxy answers before the config is written.
    if (body.on !== false) {
      const preflight = headroomRoutePreflight(name);
      if (preflight && !preflight.ok) {
        ctx.json(res, 200, { ok: false, error: preflight.detail });
        return true;
      }
      // Headroom forwards each dialect to one upstream; a restart that would strand another routed agent is refused first.
      let wanted: HeadroomUpstreams;
      let conflict: string | null;
      try {
        wanted = headroomRouteUpstreams(name);
        conflict = headroomRestartConflict(name, wanted, liveHeadroomUpstreams());
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        ctx.json(res, 409, { ok: false, error: `Headroom routes could not be inspected: ${detail}` });
        return true;
      }
      if (conflict) {
        ctx.json(res, 200, { ok: false, error: conflict });
        return true;
      }
      const runtime = await ctx.ensureRuntime(bin, wanted);
      if (!runtime.ok) {
        ctx.json(res, 200, { ok: false, error: `headroom runtime did not start: ${runtime.detail}` });
        return true;
      }
    }
    const routed = await routeHostOn(name, headroomProxyUrl());
    ctx.json(
      res,
      200,
      routed.ok ? { ok: true, detail: `${routed.detail}; it survives restarts` } : { ok: false, error: routed.detail },
    );
    return true;
  }
  return false;
}
