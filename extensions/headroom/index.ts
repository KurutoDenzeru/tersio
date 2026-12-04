// /headroom session mode: tracks the user's Headroom (headroomlabs-ai) install. Opt-in, so no preset turns it on.

import {
  getSharedComboState,
  hasModeState,
  isOmpSubagentPrompt,
  lastCustomValue,
  normalizeInputCommand,
  normalizeMode,
  reconcileSharedComboEntries,
  sessionEntries,
  setSharedComboListener,
  setSharedComboMode,
  systemPromptIncludes,
} from '../shared/session-state.ts';
import { hostIdOf, injectPromptText, onHostEvent, sessionChangeEvents, setExtensionLabel } from '../shared/host.ts';
import { announceStatus } from '../shared/status.ts';
import type { HostScope } from '../shared/plugin-settings.ts';
import { readHeadroomDefault, saveModeState } from '../shared/plugin-settings.ts';
import { resolveHeadroomBinary, setOmpHostPaths } from '../shared/utils.ts';
import { startCodexGateway } from '../shared/headroom-codex-gateway.ts';
import type { CodexGateway, CodexStream } from '../shared/headroom-codex-gateway.ts';
import { headroomHostSupported, headroomProxyPort, headroomProxyUrl, ompRoutedModelsFiles } from '../shared/headroom-proxy.ts';
import type { HeadroomUpstreams } from '../shared/headroom-proxy.ts';
import type { HeadroomRoute } from '../shared/headroom-routing.ts';
import { describeHeadroomRoute, readHeadroomRoute, sameProxyEndpoint } from '../shared/headroom-routing.ts';
import {
  headroomRestartConflict,
  headroomRoutedHosts,
  headroomRouteUpstreams,
  repairHeadroomRoute,
} from '../shared/headroom-routes.ts';
import {
  ensureHeadroomRuntime,
  liveHeadroomUpstreams,
  releaseHeadroomLease,
  touchHeadroomLease,
} from '../shared/headroom-runtime.ts';
import type {
  ExtensionApi,
  ExtensionCtx,
  InputEvent,
  SessionEntry,
  SystemPromptEvent,
} from '../shared/types.ts';

const DEFAULT_MODE = 'off';
const OMP_JUDGMENT_APIS: Record<string, true> = {
  typesafe: true,
  'openrouter-decisions': true,
  'openai-decisions': true,
  'google-decisions': true,
  'workers-ai-systemone': true,
};
const OMP_EXISTING_ROUTE = 'Headroom: an existing OMP proxy route may send prompts and credentials to the wrong upstream. Restore the original endpoint manually before continuing; requests are not blocked. Fallbacks such as commandcode may bypass Headroom.';

/** True when this session needs the proxy: the mode compresses traffic, or a route points at it. */
export function needsHeadroomProxy(mode: string, routed: boolean): boolean {
  return mode === 'on' || routed;
}
export const HEADROOM_INSTALL_HINT = 'pip install "headroom-ai[all]"';

// A successful probe holds for longer than a miss, so a turn never pays the timeout twice in a row.
const probeCache: { url: string; at: number; up: boolean } = { url: '', at: 0, up: false };

/**
 * True when anything on this machine expects the proxy: this host's route, any other agent's route,
 * or a headroom default saved for any scope. One proxy serves them all, so any of them counts.
 */
export function headroomWanted(host: string): boolean {
  if (readHeadroomRoute(host).routed || headroomRoutedHosts().length > 0) return true;
  // The shared default plus every scope the settings store names; dsh inherits the shared one.
  const scopes: Array<HostScope | null> = [null, 'omp', 'pi', 'pig', 'opencode'];
  return scopes.some((id) => normalizeMode('headroom', readHeadroomDefault(id)) === 'on');
}

/** True when headroom's proxy answers: with none, no traffic compresses and the block would lie. */
export async function headroomProxyUp(url: string = headroomProxyUrl(), budgetMs = 400): Promise<boolean> {
  const now = Date.now();
  if (probeCache.url === url && now - probeCache.at < (probeCache.up ? 30_000 : 10_000)) return probeCache.up;
  let up = false;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(budgetMs) });
    await res.body?.cancel();
    up = true;
  } catch {
    /* refused or too slow: the runtime is down */
  }
  probeCache.url = url;
  probeCache.at = now;
  probeCache.up = up;
  return up;
}

// The proxy compresses traffic below the shell layer, so the block only tells the model what changes and how to recover detail.
export function headroomInstruction(route?: HeadroomRoute): string {
  const scope = route?.routed
    ? `Compression applies to ${route.model} via ${route.provider ?? 'its provider'}.`
    : 'Headroom compression is enabled for this session.';
  return `🍃 HEADROOM MODE ACTIVE — level: on\n${scope} Tool outputs, file reads, and history may be compressed before reaching you. A compressed result can elide details; treat its elision markers as real. Recover the original by hash with the tersio_headroom MCP tool ({action:"retrieve", hash:"<HASH>"}). If that tool is not available, re-run the source command or re-read the file.`;
}

function resolveMode(entries: SessionEntry[] | null | undefined, fallback: string = DEFAULT_MODE): string {
  return lastCustomValue(entries, 'headroom-mode', (data) => normalizeMode('headroom', data?.mode)) ?? fallback;
}

// The shared off phrase; every mode honours it, so one word clears the session.
function isOffCommand(text: unknown): boolean {
  return normalizeInputCommand(text) === 'normal mode';
}


/** OMP supplies these at its extension entry: the only place a static pi-ai import resolves. */
export interface HeadroomHostHooks {
  codexStream?: CodexStream;
  streams?: Record<string, CodexStream>;
}

export default async function headroomSessionExtension(pi: ExtensionApi, hooks: HeadroomHostHooks = {}): Promise<void> {
  const host = hostIdOf(pi);
  const agentDir =
    host === 'omp' ? (pi as ExtensionApi & { pi?: { getAgentDir?: () => string } }).pi?.getAgentDir?.() : undefined;
  if (agentDir) setOmpHostPaths(agentDir);
  // A host without a known model route would get a promise its traffic never fulfils.
  const supported = headroomHostSupported(host);
  let currentMode = DEFAULT_MODE;
  let lastInjected: string | undefined = undefined;
  let unroutedNotified = false;
  let lastRepairedModel = '';
  // OMP gets a session-only gate: a dedicated Headroom child, and a provider override that dies with
  // this process. No models.yml route, no backup, and nothing for a fallback provider to inherit.
  let ompGateway: CodexGateway | null = null;
  let ompProviderInstalled = false;
  let ompGatewayStarting: Promise<{ ok: boolean; detail: string }> | undefined;
  let previousCodexWebsocket: { at: string | undefined } | null = null;
  const ompProviders = new Set<string>();
  let ompContext: ExtensionCtx | undefined;

  function uninstallOmpProviders(): void {
    const api = pi as ExtensionApi & { unregisterProvider?: (id: string) => void };
    for (const id of ompProviders) api.unregisterProvider?.(id);
    ompProviders.clear();
    ompProviderInstalled = false;
  }

  function installOmpProviders(ctx?: ExtensionCtx): void {
    if (!ompGateway) return;
    const api = pi as ExtensionApi & { registerProvider?: (id: string, config: Record<string, unknown>) => void };
    if (!api.registerProvider) throw new Error('OMP does not expose registerProvider');
    const models = (ctx?.models as { list?: () => Array<{ provider?: string; api?: string }> } | undefined)?.list?.() ?? [];
    const supported = new Set<string>();
    const unsupported = new Set<string>();
    for (const model of models) {
      if (!model.provider || (model.api && OMP_JUDGMENT_APIS[model.api] === true)) continue;
      const stream = model.api === 'openai-codex-responses' ? hooks.codexStream : hooks.streams?.[model.api ?? ''];
      (stream ? supported : unsupported).add(model.provider);
    }
    if (hooks.codexStream && !models.some((model) => model.provider === 'openai-codex')) supported.add('openai-codex');
    const providers = new Set([...supported].filter((provider) => !unsupported.has(provider)));
    for (const provider of ompProviders) {
      if (!unsupported.has(provider)) continue;
      (pi as ExtensionApi & { unregisterProvider?: (id: string) => void }).unregisterProvider?.(provider);
      ompProviders.delete(provider);
    }
    for (const provider of providers) {
      if (ompProviders.has(provider)) continue;
      api.registerProvider(provider, {
        stream: (model: Record<string, unknown>, context: unknown, options: unknown) => {
          const gateway = ompGateway;
          if (!gateway || gateway.alive?.() === false) throw new Error('Headroom: session gateway is unavailable');
          const apiName = String(model.api ?? '');
          const codex = apiName === 'openai-codex-responses';
          const stream = codex ? hooks.codexStream : hooks.streams?.[apiName];
          if (!stream) throw new Error(`Headroom: unsupported provider API ${apiName}`);
          const upstream = String(model.baseUrl ?? '');
          const fetch = (input: RequestInfo | URL, init?: RequestInit) =>
            gateway.fetch(input, init, codex ? undefined : upstream, codex ? undefined : apiName);
          const forceHttp = codex || apiName === 'openai-responses' || apiName === 'openrouter';
          const routedModel = forceHttp
            ? { ...model, ...(codex ? { baseUrl: 'http://headroom.invalid/v1' } : {}), preferWebsockets: false }
            : model;
          return stream(routedModel, context, { ...(options as object), ...(forceHttp ? { preferWebsockets: false } : {}), fetch });
        },
      });
      ompProviders.add(provider);
    }
    ompProviderInstalled = ompProviders.size > 0;
  }

  function restoreCodexWebsocket(): void {
    if (!previousCodexWebsocket) return;
    if (previousCodexWebsocket.at === undefined) delete process.env.PI_CODEX_WEBSOCKET;
    else process.env.PI_CODEX_WEBSOCKET = previousCodexWebsocket.at;
    previousCodexWebsocket = null;
  }

  async function ensureOmpGateway(): Promise<{ ok: boolean; detail: string }> {
    if (ompGateway && ompGateway.alive?.() === false) {
      uninstallOmpProviders();
      await ompGateway.close().catch(() => { });
      ompGateway = null;
    }
    if (ompGateway && ompProviderInstalled) return { ok: true, detail: 'private session transport active' };
    if (ompGatewayStarting) return ompGatewayStarting;
    if (previousCodexWebsocket === null) {
      previousCodexWebsocket = { at: process.env.PI_CODEX_WEBSOCKET };
      process.env.PI_CODEX_WEBSOCKET = '0';
    }
    const bin = resolveHeadroomBinary();
    if (!bin) {
      restoreCodexWebsocket();
      return { ok: false, detail: `Headroom binary not found on PATH. Install it yourself with: ${HEADROOM_INSTALL_HINT}` };
    }
    ompGatewayStarting = (async () => {
      try {
        if (!ompGateway) {
          const started = await startCodexGateway({ bin, port: headroomProxyPort() });
          if (!started.ok || !started.gateway) {
            restoreCodexWebsocket();
            return { ok: false, detail: started.detail };
          }
          ompGateway = started.gateway;
        }
        installOmpProviders(ompContext);
        if (!ompProviderInstalled) {
          await ompGateway.close();
          ompGateway = null;
          restoreCodexWebsocket();
          return { ok: false, detail: 'OMP streaming adapters are unavailable' };
        }
        return { ok: true, detail: `private session transport (Headroom child ${ompGateway.childPid})` };
      } catch (error) {
        uninstallOmpProviders();
        const gateway = ompGateway;
        ompGateway = null;
        if (gateway) {
          try { await gateway.close(); } catch { /* preserve the startup error */ }
        }
        restoreCodexWebsocket();
        return { ok: false, detail: `the session gateway could not start: ${(error as Error).message}` };
      }
    })().finally(() => { ompGatewayStarting = undefined; });
    return ompGatewayStarting;
  }

  function setMode(mode: string, ctx?: ExtensionCtx): boolean {
    if (!supported) return false;
    const normalized = normalizeMode('headroom', mode);
    if (!normalized) return false;
    if (host === 'omp' && normalized === 'on') void ensureOmpGateway().then((ready) => {
      if (ready.ok && currentMode === 'on') installOmpProviders(ctx);
    });
    if (host === 'omp' && normalized === 'off') {
      uninstallOmpProviders();
      restoreCodexWebsocket();
    }
    currentMode = normalized;
    unroutedNotified = false;
    pi.appendEntry?.('headroom-mode', { mode: normalized });
    setSharedComboMode('headroom', normalized);
    saveModeState(host, getSharedComboState(), true);
    announceStatus(ctx);
    return true;
  }

  // One agent process holds one lease. A session that dies without a shutdown stops refreshing it,
  // so the proxy is not held forever by a process that is gone.
  const sessionId = String(process.pid);
  let routeWarning = '';
  function warnRoute(message: string, ctx?: ExtensionCtx): void {
    if (routeWarning === message) return;
    if (ctx?.ui?.notify) {
      ctx.ui.notify(message, 'warning');
      // A print/JSON run installs a UI whose notify is a no-op, so the warning must also reach stderr.
      if (!process.stdout.isTTY) console.error(message);
    } else console.error(message);
    routeWarning = message;
  }

  setExtensionLabel(pi, 'Headroom session toggle');

  // Adopt a /tersio or /combo switch at once, so the next turn needs no reload.
  function syncFromShared(state: { headroom: string }): void {
    const mode = normalizeMode('headroom', state.headroom);
    if (host === 'omp' && mode === 'on') {
      // The provider override cannot exist before the gate does; on stays off until it answers.
      void ensureOmpGateway().then((ready) => {
        if (ready.ok && getSharedComboState().headroom === 'on') currentMode = 'on';
        else if (ready.ok) uninstallOmpProviders();
        else if (getSharedComboState().headroom === 'on') setSharedComboMode('headroom', DEFAULT_MODE);
      });
      return;
    }
    if (mode) {
      currentMode = mode;
      if (host === 'omp' && mode === 'off') {
        uninstallOmpProviders();
        restoreCodexWebsocket();
      }
    }
  }
  setSharedComboListener('headroom', syncFromShared);

  pi.registerCommand?.('headroom', {
    description: 'Toggle the Headroom token-saver mode for this session',
    handler: async (args, ctx) => {
      ompContext = ctx;
      const arg = String(args || '')
        .trim()
        .toLowerCase();
      if (!supported && arg !== 'status') {
        ctx?.ui?.notify?.('Headroom has no route for this agent.', 'warning');
        return;
      }
      if (!arg || arg === 'on') {
        if (host === 'omp') {
          const ready = await ensureOmpGateway();
          if (!ready.ok) {
            ctx?.ui?.notify?.(
              `Headroom OMP gateway unavailable: ${ready.detail}. No settings changed. Fallbacks such as commandcode also bypass Headroom.`,
              'warning',
            );
            return;
          }
          ctx?.ui?.notify?.(
            `Headroom: ${ready.detail}. Requests before activation and unsupported providers bypass Headroom.`,
            'warning',
          );
        }
        if (!setMode('on', ctx)) return;
        if (host !== 'omp' && !resolveHeadroomBinary()) {
          ctx?.ui?.notify?.(
            `Headroom binary not found on PATH. Install it yourself with: ${HEADROOM_INSTALL_HINT}`,
            'warning',
          );
        }
        return;
      }
      if (arg === 'status') {
        announceStatus(ctx);
        if (host === 'omp') {
          ctx?.ui?.notify?.(
            ompProviderInstalled && ompGateway
              ? 'Headroom: supported OMP providers use the private session transport; unsupported providers bypass it.'
              : 'Headroom: the OMP session gateway is not active; every provider, including commandcode, bypasses Headroom.',
            'info',
          );
        }
        return;
      }
      if (!setMode(arg, ctx)) {
        ctx?.ui?.notify?.('Usage: /headroom [on|off|status]', 'warning');
      }
    },
  });

  onHostEvent<InputEvent>(pi, 'input', async (event) => {
    if (event?.source === 'extension') return;
    if (currentMode !== 'off' && isOffCommand(event?.text)) setMode('off');
  });

  function restoreMode(ctx?: ExtensionCtx): void {
    unroutedNotified = false;
    lastRepairedModel = '';
    const entries = sessionEntries(ctx);
    // A subagent's branch has no Tersio entries; reconciling it would wipe shared state.
    if (hasModeState(entries)) reconcileSharedComboEntries(entries);
    // Persisted state wins, then a mode already chosen, then the configured default. `off` is the start value, not unset.
    if (!supported) {
      currentMode = DEFAULT_MODE;
      announceStatus(ctx);
      return;
    }
    const persisted = resolveMode(entries, '');
    const alreadyChosen = currentMode !== DEFAULT_MODE;
    currentMode =
      persisted || (alreadyChosen ? currentMode : normalizeMode('headroom', readHeadroomDefault(host))) || DEFAULT_MODE;
    if (host === 'omp' && currentMode !== 'on') {
      if (ompProviderInstalled) uninstallOmpProviders();
      restoreCodexWebsocket();
    }
    announceStatus(ctx);
  }

  let runtimeStarting: Promise<void> | undefined;
  // A route outlives a reboot; the proxy does not, and a route to a dead port fails the first request.
  // Fire-and-forget: the session starts now, and headroom answers within its own wait window.
  function startRuntime(ctx?: ExtensionCtx): void {
    // One proxy serves the machine, so any reason it is wanted counts: this host's mode, this host's
    // route, another agent's route, or a headroom default saved for some host.
    let upstreams: HeadroomUpstreams;
    try {
      if (!needsHeadroomProxy(currentMode, headroomWanted(host))) return;
      const routedHosts = headroomRoutedHosts();
      const upstreamHost = routedHosts[0];
      upstreams = upstreamHost ? headroomRouteUpstreams(upstreamHost) : {};
      const conflict = headroomRestartConflict(upstreamHost ?? host, upstreams, liveHeadroomUpstreams());
      if (conflict) {
        warnRoute(conflict, ctx);
        return;
      }
    } catch {
      warnRoute('Headroom: proxy not started because existing routes could not be inspected.', ctx);
      return;
    }
    const bin = resolveHeadroomBinary();
    if (!bin) return;

    // The claim is written first, so a stop from another session sees this one and leaves the proxy up.
    touchHeadroomLease(sessionId);
    // Preserve routed providers' per-dialect upstreams across proxy restarts and machine reboots.
    runtimeStarting = ensureHeadroomRuntime(bin, upstreams).then(
      (result) => {
        if (!result.ok) warnRoute(`Headroom: ${result.detail}; proxy not started.`, ctx);
      },
      () => warnRoute('Headroom: proxy startup could not be verified.', ctx),
    );
  }

  // Start, resume, and branch all land here, so every session type shows it.
  pi.on('session_start', async (_event, ctx) => {
    ompContext = ctx;
    if (agentDir) {
      let modelsDbPath = (ctx as ExtensionCtx & { modelRegistry?: { modelsDbPath?: string } }).modelRegistry
        ?.modelsDbPath;
      let profile: string | null | undefined;
      try {
        // OMP supplies this module only inside its runtime, not in other hosts or build dependencies.
        const moduleName = '@oh-my-pi/pi-utils';
        const paths = (await import(moduleName)) as {
          getModelDbPath?: (dir?: string) => string;
          getActiveProfile?: () => string | undefined;
        };
        modelsDbPath ??= paths.getModelDbPath?.(agentDir);
        if (paths.getActiveProfile) profile = paths.getActiveProfile() ?? null;
      } catch {
        /* Hosts without OMP's path module use the configured path fallback. */
      }
      setOmpHostPaths(agentDir, modelsDbPath, profile);
    }
    restoreMode(ctx);
    if (host === 'omp') {
      const model = ctx?.models?.current() ?? ctx?.model;
      try {
        if ((model && sameProxyEndpoint(model.baseUrl, headroomProxyUrl())) || ompRoutedModelsFiles().length > 0) {
          warnRoute(OMP_EXISTING_ROUTE, ctx);
        }
      } catch {
        warnRoute('Headroom: existing OMP routes could not be inspected; requests are not blocked.', ctx);
      }
      if (currentMode === 'on') {
        warnRoute('Headroom: provider discovery before session start may bypass the session gateway.', ctx);
        const ready = await ensureOmpGateway();
        if (!ready.ok) warnRoute(`Headroom OMP gateway unavailable: ${ready.detail}. Requests may bypass Headroom.`, ctx);
        else installOmpProviders(ctx);
      }
      return;
    }
    startRuntime(ctx);
  });

  // The host adapter names the switch events it emits, so this stays free of any one host's naming.
  for (const event of sessionChangeEvents(pi)) {
    onHostEvent(pi, event, async (_event, ctx) => {
      restoreMode(ctx);
    });
  }

  pi.on('before_provider_request', async (_event, ctx) => {
    const model = ctx.model ?? ctx.models?.current();
    const routed = model ? sameProxyEndpoint(model.baseUrl, headroomProxyUrl()) : false;
    if (host === 'omp') {
      if (ompProviderInstalled && ompGateway?.alive?.() === false) {
        warnRoute(
          'Headroom: the dedicated Headroom child exited; Codex requests fail closed until /headroom on starts a new gate.',
          ctx,
        );
      } else if (routed) warnRoute(OMP_EXISTING_ROUTE, ctx);
      else if (currentMode === 'on' && model && !ompProviders.has(model.provider)) {
        warnRoute('Headroom: this provider is not supported by the session transport and bypasses Headroom.', ctx);
      }
      return;
    }
    if (!routed) return;
    try {
      const conflict = headroomRestartConflict(host, {}, liveHeadroomUpstreams());
      if (conflict) {
        warnRoute(conflict, ctx);
        return;
      }
      touchHeadroomLease(sessionId);
      const bin = resolveHeadroomBinary();
      const ready = bin ? await ensureHeadroomRuntime(bin) : { ok: false, detail: 'Headroom executable is unavailable' };
      if (!ready.ok) warnRoute(`Headroom: ${ready.detail}; the request may continue.`, ctx);
    } catch {
      warnRoute('Headroom: proxy readiness could not be verified; the request may continue.', ctx);
    }
  });

  // Model endpoints remain routed across agent exits, so quitting releases only this session's claim.
  // A reload keeps the same claim because the process relaunches and uses it again.
  pi.on('session_shutdown', async (event) => {
    if (host === 'omp') {
      if (ompGatewayStarting) await ompGatewayStarting;
      uninstallOmpProviders();
      const gateway = ompGateway;
      ompGateway = null;
      if (gateway) await gateway.close();
      restoreCodexWebsocket();
      return;
    }
    const reason = (event as { reason?: unknown } | undefined)?.reason;
    if (reason === 'reload' || reason === 'new' || reason === 'resume' || reason === 'fork') return;
    await releaseHeadroomLease(sessionId).catch(() => {
      /* a lease that cannot be removed must not interrupt agent shutdown */
    });
  });

  if (host === 'omp' && normalizeMode('headroom', readHeadroomDefault(host)) === 'on') {
    currentMode = 'on';
    previousCodexWebsocket = { at: process.env.PI_CODEX_WEBSOCKET };
    process.env.PI_CODEX_WEBSOCKET = '0';
  }

  pi.on<SystemPromptEvent>('before_agent_start', async (event: SystemPromptEvent, ctx?: ExtensionCtx) => {
    if (host === 'omp') {
      if (currentMode !== 'on' || !ompProviderInstalled) return;
      const instruction = `${headroomInstruction()}\nSupported OMP chat providers use the session transport; unsupported providers bypass it. Native judgment requests bypass Headroom.`;
      if (systemPromptIncludes(event.systemPrompt, instruction)) return;
      const stale = lastInjected;
      lastInjected = instruction;
      return injectPromptText(pi, event, { text: instruction, staleMarker: stale, sectionTag: 'headroom' });
    }
    const mode = isOmpSubagentPrompt(event.systemPrompt) ? getSharedComboState().headroom : currentMode;
    currentMode = mode || DEFAULT_MODE;
    if (!mode || mode === 'off') return;
    // Nothing is compressed when the tool is absent, so the block would lie to the model.
    if (!resolveHeadroomBinary()) return;
    // The proxy this session's start began must be settled before the route is judged, or a slow start reads as a dead proxy.
    await runtimeStarting;
    if (!(await headroomProxyUp())) return;
    let route = readHeadroomRoute(host);
    const repairKey = `${route.provider ?? ''}:${route.model ?? ''}`;
    if (!route.routed && repairKey !== lastRepairedModel) {
      lastRepairedModel = repairKey;
      const repaired = await repairHeadroomRoute(host);
      if (repaired.ok) {
        route = readHeadroomRoute(host);
        ctx?.ui?.notify?.(
          `Headroom: another tool reset this agent's route. ${repaired.detail}. Reopen /model so this session uses it.`,
          'info',
        );
      }
    }
    if (!route.measured || !route.routed) {
      if (!unroutedNotified) {
        unroutedNotified = true;
        ctx?.ui?.notify?.(
          `Headroom is on, but this agent does not route through it. ${describeHeadroomRoute(route)}. Route it with: tersio install --host ${host} --headroom-default on.`,
          'warning',
        );
      }
      return;
    }
    const instruction = headroomInstruction(route);
    // Match the whole instruction, so a re-presented prompt cannot stack it.
    if (systemPromptIncludes(event.systemPrompt, instruction)) return;
    // The previous block is replaced, not stacked on.
    const stale = lastInjected;
    lastInjected = instruction;
    return injectPromptText(pi, event, { text: instruction, staleMarker: stale, sectionTag: 'headroom' });
  });
}
