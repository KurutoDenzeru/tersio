// Tokenfold routes: install the binary, start its proxy, and point an agent at it for good. One
// action per agent — no per-session wrap, no ledger of which tool was wrapped when.

import type http from 'node:http';
import {hostCap} from '../extensions/shared/host-caps.ts';
import {
    tokenfoldHostDurable,
    tokenfoldProxyPort,
    tokenfoldProxyUrl,
    type TokenfoldUpstreams,
    ompDashboardPort,
} from '../extensions/shared/tokenfold-proxy.ts';
import {describeTokenfoldRoute, readTokenfoldRoute} from '../extensions/shared/tokenfold-routing.ts';
import {
    tokenfoldRestartConflict,
    tokenfoldRoutePreflight,
    tokenfoldRouteUpstreams,
    routeHostOff,
    routeHostOn,
    routedTokenfoldUpstreams,
    type RoutedUpstreams,
} from '../extensions/shared/tokenfold-routes.ts';
import {liveTokenfoldUpstreams, tersioBridgeOn} from '../extensions/shared/tokenfold-runtime.ts';
import {readTokenfoldReport} from '../extensions/shared/agent-stats.ts';
import {detectHosts} from './hosts.ts';
import {codexPresent, resolveTokenfoldBinary, resolveHostBinary} from '../extensions/shared/utils.ts';
import {effectiveLitellmCompression} from '../extensions/shared/plugin-settings.ts';
import {gatewayStatus, litellmGatewaySettings} from '../extensions/shared/litellm-runtime.ts';

export interface TokenfoldRouteCtx {
  json: (res: Pick<http.ServerResponse, 'writeHead' | 'end'>, code: number, body: unknown) => void;
  bodyOf: (req: http.IncomingMessage) => Promise<Record<string, unknown>>;
  spawnTokenfoldInstall: () => boolean;
  tokenfoldInstallState: () => { startedAt: number; code: number | null; error: string | null };
  ensureRuntime: (bin: string, upstreams?: TokenfoldUpstreams) => Promise<{ ok: boolean; detail: string }>;
}

/** True when the route was answered. */
export async function handleTokenfoldRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: TokenfoldRouteCtx,
): Promise<boolean> {
  if (req.url === '/api/tokenfold/install' && req.method === 'GET') {
    ctx.json(res, 200, { ok: true, present: resolveTokenfoldBinary() !== null, ...ctx.tokenfoldInstallState() });
    return true;
  }
  // The Tools page reads this after its ledger rows, so a slow savings CLI never holds the table.
  if (req.url === '/api/tokenfold/gain' && req.method === 'GET') {
    ctx.json(res, 200, { ok: true, tokenfold: await readTokenfoldReport() });
    return true;
  }
  if (req.url === '/api/tokenfold/install' && req.method === 'POST') {
    if (resolveTokenfoldBinary()) {
      ctx.json(res, 200, { ok: true, present: true });
      return true;
    }
    if (!ctx.spawnTokenfoldInstall()) {
      ctx.json(res, 500, { ok: false, error: 'cannot start the install here — run: pip install "tokenfold-ai[all]"' });
      return true;
    }
    ctx.json(res, 202, { ok: true, pending: true });
    return true;
  }
  // The Tools page and the drawer can start tokenfold's own runtime; a switch alone cannot.
  if (req.url === '/api/tokenfold/runtime' && req.method === 'POST') {
    const bin = resolveTokenfoldBinary();
    if (!bin) {
      ctx.json(res, 400, { ok: false, error: 'tokenfold is not installed' });
      return true;
    }
    let needs: RoutedUpstreams;
    try {
      needs = routedTokenfoldUpstreams();
    } catch (error) {
      ctx.json(res, 409, { ok: false, error: `Tokenfold routes could not be inspected: ${(error as Error).message}` });
      return true;
    }
    ctx.json(
      res,
      200,
      needs.conflict ? { ok: false, error: needs.conflict } : await ctx.ensureRuntime(bin, needs.upstreams),
    );
    return true;
  }
  // Every Tersio agent, with the one fact a reader needs: does its traffic reach the proxy.
  if (req.url === '/api/tokenfold/route' && req.method === 'GET') {
    const bin = resolveTokenfoldBinary();
    // The page reads this on open: bring the proxy up so the status reflects a running transport.
    if (bin && !(await import('../extensions/shared/tokenfold-runtime.ts')).tokenfoldRuntimeUp()) {
      try {
        let upstreams = routedTokenfoldUpstreams().upstreams;
        if (Object.keys(upstreams).length === 0) {
          for (const host of ['opencode', 'pi', 'pig', 'dsh', 'codex', 'claude']) {
            const candidate = tokenfoldRouteUpstreams(host);
            if (Object.keys(candidate).length > 0) {
              upstreams = candidate;
              break;
            }
          }
        }
        if (Object.keys(upstreams).length > 0) await ctx.ensureRuntime(bin, upstreams);
      } catch {
        /* a missing upstream keeps the proxy down; the page reports it */
      }
    }
    const targets = detectHosts()
      .filter((host) => hostCap(host.id)?.tokenfold === true)
      .map((host) => {
        const route = readTokenfoldRoute(host.id);
        return {
          name: host.id,
          label: host.label,
          agentInstalled: host.installed,
          agentPresent: host.id === 'codex' ? codexPresent() : resolveHostBinary(host.bin) !== null,
          routed: route.routed,
          durable: tokenfoldHostDurable(host.id),
          detail: describeTokenfoldRoute(route),
        };
      });
    // The port travels with the route list: one line states where agents point and where the
    // OMP session bridge answers. The bridge exists only while an OMP session runs, so its port
    // is reported only when something actually answers there.
    const bridgePort = ompDashboardPort(tokenfoldProxyPort());
    // Identity comes from the bridge's own header: a bare TCP answer proves only that something listens.
    const bridgeUp = await tersioBridgeOn(bridgePort);
    // LiteLLM ownership is reported next to the route: policy always, liveness only when the
    // user enabled the managed stack (a probe to a stopped gateway buys nothing).
    const litellmSettings = litellmGatewaySettings();
    const litellm = {
      policy: effectiveLitellmCompression(),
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
      endpoint: tokenfoldProxyUrl(),
      port: tokenfoldProxyPort(),
      sessionBridgePort: bridgeUp ? bridgePort : null,
      targets,
      litellm,
    });
    return true;
  }
  if (req.url === '/api/tokenfold/route' && req.method === 'POST') {
    const body = await ctx.bodyOf(req);
    const name = String(body.name ?? '');
    const cap = hostCap(name);
    if (!cap?.tokenfold) {
      ctx.json(res, 400, { ok: false, error: 'unknown agent' });
      return true;
    }
    if (body.on === false) {
      const removed = await routeHostOff(name).catch((error: unknown) => ({
        ok: false,
        detail: `${name}: Tokenfold route could not be restored: ${error instanceof Error ? error.message : String(error)}`,
      }));
      // Other OMP profiles share this proxy even when the current profile was just restored.
      ctx.json(
        res,
        200,
        removed.ok
          ? { ok: true, detail: `${removed.detail}; the shared proxy was not stopped` }
          : { ok: false, error: removed.detail },
      );
      return true;
    }
    const bin = resolveTokenfoldBinary();
    if (!bin) {
      ctx.json(res, 400, { ok: false, error: 'tokenfold is not installed' });
      return true;
    }
    // A route points the agent at the proxy, so the proxy answers before the config is written.
    if (body.on !== false) {
      const preflight = tokenfoldRoutePreflight(name);
      if (preflight && !preflight.ok) {
        ctx.json(res, 200, { ok: false, error: preflight.detail });
        return true;
      }
      // Tokenfold forwards each dialect to one upstream; a restart that would strand another routed agent is refused first.
      let wanted: TokenfoldUpstreams;
      let conflict: string | null;
      try {
        const needs = routedTokenfoldUpstreams(name);
        wanted = needs.upstreams;
        conflict = needs.conflict ?? tokenfoldRestartConflict(name, tokenfoldRouteUpstreams(name), liveTokenfoldUpstreams());
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        ctx.json(res, 409, { ok: false, error: `Tokenfold routes could not be inspected: ${detail}` });
        return true;
      }
      if (conflict) {
        ctx.json(res, 200, { ok: false, error: conflict });
        return true;
      }
      const runtime = await ctx.ensureRuntime(bin, wanted);
      if (!runtime.ok) {
        ctx.json(res, 200, { ok: false, error: `tokenfold runtime did not start: ${runtime.detail}` });
        return true;
      }
    }
    const routed = await routeHostOn(name, tokenfoldProxyUrl());
    ctx.json(
      res,
      200,
      routed.ok ? { ok: true, detail: `${routed.detail}; it survives restarts` } : { ok: false, error: routed.detail },
    );
    return true;
  }
  return false;
}
