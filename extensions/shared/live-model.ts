// The model a session will call, reported by its host context. A host config names the default
// only when the user pinned one, so a session still runs on a model the config never names.

/** The model a session is about to call, reported by its host context. */
export interface LiveModel {
  provider: string;
  id: string;
}

// Memory only: a fresh process reads the config again.
const liveModels = new Map<string, LiveModel>();

/** Record the model one host session will call, or drop it when the host named none. */
export function setLiveModel(host: string, model: LiveModel | null): void {
  if (model && model.provider && model.id) liveModels.set(host, model);
  else liveModels.delete(host);
}

/** The provider/model selector a running session reported for one host. */
export function liveModelFor(host: string): LiveModel | null {
  return liveModels.get(host) ?? null;
}

/** The selector a session reported, as the host writes it: `provider/model`. */
export function liveSelector(host: string): string | null {
  const live = liveModelFor(host);
  return live ? `${live.provider}/${live.id}` : null;
}

function env(name: string): string {
  return (process.env[name] ?? '').trim();
}

/** The model and provider Pi and PiG run: the config pin, the live session, then the session env. */
export function activePiModel(settings: Record<string, unknown>, host: string): {model: string; provider: string} {
  const live = liveModelFor(host);
  const model =
    (typeof settings.defaultModel === 'string' && settings.defaultModel) ||
    liveSelector(host) ||
    env('PI_MODEL') ||
    '';
  const named =
    (typeof settings.defaultProvider === 'string' && settings.defaultProvider) ||
    (live ? live.provider : '') ||
    env('PI_PROVIDER');
  const provider = named || (model.includes('/') ? model.slice(0, model.indexOf('/')) : '');
  return {model, provider};
}
