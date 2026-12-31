// The in-session add-on updater behind /tersio update. Node built-ins only. rtk's binary is its own to update.

import { execFileSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { patchState } from './state.ts';
import {
  CAVEMAN_BODY_PATHS,
  CAVEMAN_RAW,
  RTK_INSTALL_DOCS,
  RTK_RELEASE_API,
  cavemanRelease,
  fetchJson,
  findPackageRoot,
  homeDir,
  httpsGet,
  sha256Hex,
  normalizeRtkVersion,
  readTextIfExists,
  resolveRtkBinary,
} from './utils.ts';
import type { RtkRelease } from './utils.ts';

const EXTENSION_DIR = path.dirname(fileURLToPath(import.meta.url));

const RTK_BINARY = resolveRtkBinary();
// Beside this file: a retired agent-tree copy has no `caveman` sibling, so fall back to the OMP plugin.
const CAVEMAN_SIBLING = (name: string): string => path.join(EXTENSION_DIR, '..', 'caveman', name);

function cavemanRule(name: string): string {
  const beside = CAVEMAN_SIBLING(name);
  if (fsSync.existsSync(beside)) return beside;
  const plugin = path.join(
    homeDir(),
    '.omp',
    'plugins',
    'node_modules',
    '@krtclcdy',
    'tersio',
    'extensions',
    'caveman',
    name,
  );
  return fsSync.existsSync(plugin) ? plugin : beside;
}

const CAVEMAN_LOCAL = cavemanRule('rule.md');
// `rule.md` is upstream's body with one adapted line, so a refresh re-applies the adaptation.
const adaptCavemanFull = (text: string): string =>
  text.replace('`/caveman-compress` exempt.', '`/caveman-compress`, where the host offers it, is exempt.');
const CAVEMAN_TRACKED: ReadonlyArray<{ file: string; body: string; adapt?: (text: string) => string }> = [
  { file: CAVEMAN_LOCAL, body: CAVEMAN_BODY_PATHS.full, adapt: adaptCavemanFull },
  { file: cavemanRule('rule-ultra.md'), body: CAVEMAN_BODY_PATHS.ultra },
  { file: cavemanRule('rule-megacave.md'), body: CAVEMAN_BODY_PATHS.megacave },
];

/** One body at a published release, so a fetch names the version it wrote. */
function cavemanBodyUrl(tag: string, body: string): string {
  return `${CAVEMAN_RAW}/${tag}/${body}`;
}
export { adaptCavemanFull };
// Host-neutral: this updater runs inside pi, OMP, and OpenCode alike.
const RELOAD_MSG = 'Reminder: restart your agent (or reload extensions) for updates to take effect.';

function shortHash(text: string): string {
  return sha256Hex(text).slice(0, 16);
}

interface AddonUpdaterCtx {
  cwd?: string;
  ui?: {
    notify?: (message: string, level?: string) => void;
  };
}

type NotifyLevel = 'info' | 'warning' | 'error';

function notify(ctx: AddonUpdaterCtx | undefined, msg: string, level: NotifyLevel): void {
  ctx?.ui?.notify?.(String(msg), level);
}

function report(ctx: AddonUpdaterCtx | undefined, msg: string, level: NotifyLevel): string {
  notify(ctx, msg, level);
  return msg;
}

export async function runAddonUpdate(ctx: AddonUpdaterCtx, target: string, dryRun = false): Promise<string> {
  const results: string[] = [];
  const updaters: Record<string, () => Promise<string>> = {
    rtk: () => updateRtk(ctx),
    caveman: () => updateCaveman(ctx, dryRun),
  };
  if (target === 'all') {
    notify(ctx, `tersio update all${dryRun ? ' dry-run' : ''}: starting rtk → caveman sequentially…`, 'info');
    for (const name of ['rtk', 'caveman']) results.push(await updaters[name]());
    if (!dryRun) results.push(RELOAD_MSG);
    notify(ctx, `tersio update all ${dryRun ? 'dry-run ' : ''}complete.${dryRun ? '' : ` ${RELOAD_MSG}`}`, 'info');
  } else if (Object.hasOwn(updaters, target)) {
    results.push(await updaters[target]());
  } else {
    const m = 'Usage: /tersio update <rtk|caveman|all> [--dry-run]';
    return report(ctx, m, 'warning');
  }
  const out = results.join('\n\n');
  // The per-file report names the release a body came from, so it reaches the user and not only the caller.
  if (out.trim()) notify(ctx, out, 'info');
  return out;
}

/** rtk updates itself through its own installer; this reports whether one is waiting, and never touches the binary. */
async function updateRtk(ctx: AddonUpdaterCtx): Promise<string> {
  if (!RTK_BINARY) return report(ctx, `RTK: not installed — get it from ${RTK_INSTALL_DOCS}`, 'warning');
  let local: string;
  try {
    local = normalizeRtkVersion(
      execFileSync(RTK_BINARY, ['--version'], {
        encoding: 'utf8',
        windowsHide: true,
        shell: false,
        timeout: 10000,
      }).trim(),
    );
  } catch (e) {
    return report(ctx, `RTK: ${RTK_BINARY} --version failed: ${(e as Error).message}`, 'warning');
  }
  let latest: string;
  try {
    latest = normalizeRtkVersion((await fetchJson<RtkRelease>(RTK_RELEASE_API)).tag_name);
  } catch (e) {
    return report(ctx, `RTK ${local}: cannot fetch release info: ${(e as Error).message}`, 'warning');
  }
  if (!latest || latest === local) return report(ctx, `RTK ${local} is up to date.`, 'info');
  return report(
    ctx,
    `RTK ${latest} is available (installed ${local}). Tersio does not install the binary — update it with the rtk installer: ${RTK_INSTALL_DOCS}`,
    'info',
  );
}

async function updateCaveman(ctx: AddonUpdaterCtx, dryRun = false): Promise<string> {
  // In a checkout the rule bodies are tracked files: an in-session update would rewrite the repository.
  if (fsSync.existsSync(path.join(findPackageRoot(EXTENSION_DIR), 'cmd', 'tersio', 'main.go')))
    return report(
      ctx,
      'Caveman update skipped: this Tersio runs from a source checkout; its rule bodies are tracked files (use: tersio upstream).',
      'info',
    );
  const results: string[] = [];
  const tag = await cavemanRelease();
  if (!tag) {
    results.push(report(ctx, 'Caveman update failed: no published release could be read', 'warning'));
    return results.join('\n');
  }
  for (const { file, body, adapt } of CAVEMAN_TRACKED) {
    const name = path.basename(file);
    let remoteText: string;
    try {
      remoteText = await httpsGet(cavemanBodyUrl(tag, body));
    } catch (e) {
      results.push(report(ctx, `Caveman ${name} update failed: ${(e as Error).message}`, 'warning'));
      continue;
    }

    // A tracked fork compares against the text it would write, so an adapted body still reads up to date.
    const nextText = adapt ? adapt(remoteText) : remoteText;
    const remoteHash = shortHash(nextText);
    const oldLocal = await readTextIfExists(file);
    const oldHash = oldLocal ? shortHash(oldLocal) : null;
    if (oldHash === remoteHash) {
      results.push(`${name} up to date: ${remoteHash} (release ${tag})`);
      continue;
    }

    if (dryRun) {
      results.push(`Caveman dry-run: would write ${file}\nold=${oldHash || '—'} new=${remoteHash}.`);
      continue;
    }

    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const backupPath = `${file}.bak`;
      if (oldLocal !== null) await fs.writeFile(backupPath, oldLocal, 'utf8');
      await fs.writeFile(file, nextText, 'utf8');
      const writtenHash = shortHash(await fs.readFile(file, 'utf8'));
      if (writtenHash !== remoteHash) {
        if (oldLocal !== null) await fs.writeFile(file, oldLocal, 'utf8');
        throw new Error(
          `written hash ${writtenHash} did not match remote ${remoteHash}${oldLocal !== null ? '; restored backup' : ''}`,
        );
      }
      results.push(
        `Caveman ${name} updated → ${file}\nold=${oldHash || '—'} new=${remoteHash} release=${tag}\nbackup=${oldLocal !== null ? backupPath : '—'}\n${RELOAD_MSG}`,
      );
    } catch (e) {
      results.push(`Caveman ${name} update failed: ${(e as Error).message}`);
    }
  }
  if (!dryRun && tag) patchState({ cavemanUpstream: { tag, at: Date.now() } });
  const summary = results.join('\n');
  notify(ctx, `Caveman update finished. ${RELOAD_MSG}`, 'info');
  return summary;
}

export default function updaterExtension(): void {}
