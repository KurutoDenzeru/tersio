// /tokenfold session mode: a bundled tokenfold proxy compresses tool output before the model reads it.
// The bundle installs on first use; the proxy and the route belong to Tersio, so one switch covers every host.
import {hostIdOf, injectPromptText, setExtensionLabel} from '../shared/host.ts';
import {announceStatus} from '../shared/status.ts';
import {readTokenfoldDefault, saveModeState} from '../shared/plugin-settings.ts';
import {
  getSharedComboState,
  normalizeMode,
  reconcileSharedComboEntries,
  sessionEntries,
  setSharedComboListener,
  setSharedComboMode,
  systemPromptIncludes,
} from '../shared/session-state.ts';
import {readTokenfoldRoute, setLiveModel} from '../shared/tokenfold-routing.ts';
import type {TokenfoldRoute} from '../shared/tokenfold-routing.ts';
import {tokenfoldProxyUrl} from '../shared/tokenfold-proxy.ts';
import {ensureTokenfoldRuntime, tokenfoldProxyPid, tokenfoldRuntimeUp} from '../shared/tokenfold-runtime.ts';
import {routeHostOff, routeHostOn, routedTokenfoldUpstreams} from '../shared/tokenfold-routes.ts';
import type {ExtensionApi, ExtensionCtx, SystemPromptEvent} from '../shared/types.ts';

const DEFAULT_MODE = 'off';
export const TOKENFOLD_INSTALL_HINT = 'Run /tokenfold on to install the tokenfold bundle.';

/** The model this session will call. A host whose config pins no default still names one here. */
function rememberSessionModel(host: string, ctx?: ExtensionCtx): void {
  const model = ctx?.model ?? ctx?.models?.current?.();
  const provider = typeof model?.provider === 'string' ? model.provider : '';
  const id = typeof model?.id === 'string' ? model.id : '';
  setLiveModel(host, provider && id ? {provider, id} : null);
}
/** The provider and model a route serves, so a later switch is noticed. */
function modelKey(route: TokenfoldRoute): string {
  return `${route.provider ?? ''}/${route.model ?? ''}`;
}

export const TOKENFOLD_INSTRUCTION =
  'Tool output may arrive compressed by Tokenfold. Compressed items carry a marker; call the tokenfold retrieve tool when a detail is missing.';

function resolveMode(entries: ReturnType<typeof sessionEntries> | null | undefined, fallback: string = DEFAULT_MODE): string {
  for (const entry of [...(entries ?? [])].toReversed()) {
    if (entry.type === 'custom' && entry.customType === 'tokenfold-mode') {
      const mode = normalizeMode('tokenfold', (entry.data as { mode?: unknown } | undefined)?.mode);
      if (mode) return mode;
    }
  }
  return normalizeMode('tokenfold', fallback) || DEFAULT_MODE;
}

export default async function tokenfoldSessionExtension(pi: ExtensionApi): Promise<void> {
  const host = hostIdOf(pi);
  let currentMode = DEFAULT_MODE;
  let routedKey = '';



  setExtensionLabel(pi, 'Tokenfold session toggle');

  function setMode(mode: string, ctx?: ExtensionCtx): boolean {
    const normalized = normalizeMode('tokenfold', mode);
    if (!normalized) return false;
    currentMode = normalized;
    pi.appendEntry?.('tokenfold-mode', { mode: normalized });
    setSharedComboMode('tokenfold', normalized);
    saveModeState(host, getSharedComboState(), true);
    announceStatus(ctx);
    return true;
  }

  setSharedComboListener('tokenfold', (state: { tokenfold: string }) => {
    const mode = normalizeMode('tokenfold', state.tokenfold);
    if (mode) currentMode = mode;
  });

  pi.registerCommand?.('tokenfold', {
    description: 'Toggle the tokenfold token-saver mode for this session',
    handler: async (args, ctx) => {
      const arg = String(args || '').trim().toLowerCase();
      if (!arg || arg === 'status') {
        const route = readTokenfoldRoute(host);
        ctx?.ui?.notify?.(`tokenfold: ${currentMode}; ${route.routed ? "routed" : "not routed"}; proxy ${tokenfoldProxyUrl()}`, 'info');
        return;
      }
      if (arg === 'off') {
        setMode('off', ctx);
        const off = await routeHostOff(host);
        if (!off.ok) ctx?.ui?.notify?.(off.detail, 'warning');
        return;
      }
      if (arg !== 'on') {
        ctx?.ui?.notify?.('Usage: /tokenfold on|off|status', 'info');
        return;
      }
      rememberSessionModel(host, ctx);
      const needs = routedTokenfoldUpstreams(host);
      if (needs.conflict) {
        ctx?.ui?.notify?.(needs.conflict, 'warning');
        return;
      }
      const runtime = await ensureTokenfoldRuntime(needs.upstreams);
      if (!runtime.ok) {
        ctx?.ui?.notify?.(runtime.detail, 'warning');
        return;
      }
      const routed = await routeHostOn(host);
      if (!routed.ok) {
        ctx?.ui?.notify?.(routed.detail, 'warning');
        return;
      }
      routedKey = modelKey(readTokenfoldRoute(host));
      setMode('on', ctx);
    },
  });

  async function startIfOn(ctx?: ExtensionCtx): Promise<void> {
    if (currentMode !== 'on') return;
    const needs = routedTokenfoldUpstreams(host);
    if (needs.conflict) return;
    const runtime = await ensureTokenfoldRuntime(needs.upstreams);
    if (!runtime.ok) {
      ctx?.ui?.notify?.(runtime.detail, 'warning');
      return;
    }
    const routed = await routeHostOn(host);
    if (!routed.ok) {
      ctx?.ui?.notify?.(routed.detail, 'warning');
      return;
    }
    routedKey = modelKey(readTokenfoldRoute(host));
  }

  pi.on?.('session_start', async (_event: unknown, ctx?: ExtensionCtx) => {
    reconcileSharedComboEntries(sessionEntries(ctx));
    currentMode = resolveMode(sessionEntries(ctx), readTokenfoldDefault(host));
    rememberSessionModel(host, ctx);
    if (currentMode === 'on') await startIfOn(ctx);
  });

  pi.on?.('session_shutdown', async () => {
    // The proxy is shared by every session, so a shutdown leaves it running.
  });

  pi.on?.<SystemPromptEvent>(
    'before_agent_start',
    async (event: SystemPromptEvent | undefined, ctx?: ExtensionCtx) => {
      if (currentMode !== 'on') return;
      rememberSessionModel(host, ctx);
      // A model switch, a new provider, a router that rewrote its config, or a dead proxy: put the route back before the request goes out.
      const route = readTokenfoldRoute(host);
      const alive = route.routed && tokenfoldProxyPid() !== null;
      if (route.provider && (modelKey(route) !== routedKey || !alive)) await startIfOn(ctx);
      if (!event || systemPromptIncludes(event.systemPrompt, TOKENFOLD_INSTRUCTION)) return;
      return injectPromptText(pi, event, { text: TOKENFOLD_INSTRUCTION, sectionTag: 'tokenfold' });
    },
  );
}

export {tokenfoldRuntimeUp};
