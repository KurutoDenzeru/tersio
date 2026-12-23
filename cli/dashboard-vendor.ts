// Vendor routes: update or remove the one third-party binary Tersio ships for — Headroom. rtk's
// binary is its own install; Tersio only binds it into an agent.

import {spawn} from 'node:child_process';
import type http from 'node:http';
import {recordActivity} from './activity.ts';
import {removeHeadroomBinary} from './uninstall.ts';
import {homeDir, resolveHeadroomBinary} from '../extensions/shared/utils.ts';

export interface VendorRouteCtx {
  json: (res: Pick<http.ServerResponse, 'writeHead' | 'end'>, code: number, body: unknown) => void;
  bodyOf: (req: http.IncomingMessage) => Promise<Record<string, unknown>>;
  spawnHeadroomInstall: () => boolean;
  isVendorTool: (tool: string) => tool is 'headroom';
}

/** True when the route was answered. */
export async function handleVendorRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: VendorRouteCtx,
): Promise<boolean> {
  if (req.url === '/api/vendor/update' && req.method === 'POST') {
    const body = await ctx.bodyOf(req);
    const tool = String(body.tool ?? '');
    if (!ctx.isVendorTool(tool)) {
      ctx.json(res, 400, { ok: false, error: 'unknown tool' });
      return true;
    }
    if (tool === 'headroom') {
      const bin = resolveHeadroomBinary();
      if (!bin) {
        if (!ctx.spawnHeadroomInstall()) {
          ctx.json(res, 500, { ok: false, error: 'cannot find the tersio entry point' });
          return true;
        }
        ctx.json(res, 200, { ok: true, detail: 'headroom installs in the background' });
        return true;
      }
      // The reporter has no TTY, so headroom's own "Proceed with the upgrade?" prompt would answer
      // itself with Aborted. --yes is what makes this run at all.
      const child = spawn(bin, ['update', '--yes'], { detached: true, stdio: 'ignore', cwd: homeDir() });
      child.unref();
      recordActivity('agent', 'Headroom update started');
      ctx.json(res, 200, { ok: true, detail: 'headroom updates in the background' });
      return true;
    }
    ctx.json(res, 400, { ok: false, error: 'rtk is not managed here' });
    return true;
  }
  if (req.url === '/api/vendor/uninstall' && req.method === 'POST') {
    const body = await ctx.bodyOf(req);
    const tool = String(body.tool ?? '');
    if (!ctx.isVendorTool(tool)) {
      ctx.json(res, 400, { ok: false, error: 'unknown tool' });
      return true;
    }
    const removed = await removeHeadroomBinary(false);
    if (removed) recordActivity('agent', 'Headroom uninstalled');
    ctx.json(
      res,
      removed ? 200 : 409,
      removed
        ? { ok: true, detail: 'headroom-ai uninstalled' }
        : { ok: false, error: 'Headroom was not removed; check the server log for the reason' },
    );
    return true;
  }
  return false;
}
