// RTK owns its own host wiring: one `rtk init -g --agent <name>` writes the hook and registers it.
import {existsSync, promises as fs} from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {ompAgentDir, piAgentDir, pigAgentDir, shimCommand, withResolvers} from '../extensions/shared/utils.ts';
import {removeExtensionFromConfig} from './common.ts';
import type {HostId} from '../extensions/shared/host-caps.ts';
import {hostCap} from '../extensions/shared/host-caps.ts';

export interface WiringOptions {
  dryRun?: boolean;
  quiet?: boolean;
  verbose?: boolean;
}

function shortError(e: unknown): string {
  const err = e as Error & { stderr?: string; code?: string | number; signal?: string };
  return [err.code !== undefined ? `code ${err.code}` : '', err.signal ?? '', err.stderr?.trim(), err.message]
    .filter(Boolean)
    .join(' · ')
    .slice(0, 200);
}

function run(cmd: string, args: string[], timeout: number): Promise<void> {
  const { promise, resolve, reject } = withResolvers<void>();
  const shim = shimCommand(cmd, args);
  execFile(shim.cmd, shim.args, { timeout, encoding: 'utf8' }, (err, _stdout, stderr) => {
    if (err) {
      (err as Error & { stderr?: string }).stderr = String(stderr || '');
      reject(err);
    } else resolve();
  });
  return promise;
}

async function init(rtkBin: string, agent: string): Promise<void> {
  try {
    await run(rtkBin, ['init', '-g', '--agent', agent], 30_000);
  } catch {
    // A fresh binary can lose its first exec to macOS Gatekeeper: settle, then retry once.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await run(rtkBin, ['init', '-g', '--agent', agent], 30_000);
  }
}

/** The agent directory whose tree holds a host's rtk hook, when Tersio owns that host's rewrite. */
function pluginHookDir(host: HostId): string | null {
  if (host === 'omp') return ompAgentDir();
  if (host === 'pi') return piAgentDir();
  if (host === 'pig') return pigAgentDir();
  return null;
}

/** `rtk init` wrote a hook beside Tersio's own; drop that generated file, never a hand-written one. */
async function dropGeneratedHook(host: HostId, options: WiringOptions): Promise<void> {
  const dir = pluginHookDir(host);
  if (!dir) return;
  const file = path.join(dir, 'extensions', 'rtk.ts');
  const config = path.join(dir, host === 'omp' ? 'config.yml' : 'settings.json');
  let text: string | null = null;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.log(`  [warn] could not read ${file}: ${shortError(e)}`);
      return;
    }
  }
  // Only the generated hook, or a line whose file is already gone, may go; a hand-written hook stays.
  if (text !== null && (!text.includes('RTK Pi extension') || !text.includes('rtk rewrite'))) return;
  if (text !== null) {
    if (options.dryRun) {
      console.log(`  [dry-run] would remove ${file} (Tersio's rtk hook replaces it)`);
      return;
    }
    await fs.rm(file);
  }
  // The config line rtk wrote would name a missing module, so drop it too.
  await removeExtensionFromConfig(config, file, 'generated rtk hook', options);
  if (text !== null && !options.quiet) console.log(`  [rm] ${file} (Tersio's rtk hook replaces it)`);
}

/** One host's RTK binding. OpenCode's rewrite rides inside the Tersio plugin. */
export async function wireRtk(rtkBin: string, host: HostId, options: WiringOptions = {}): Promise<boolean> {
  const cap = hostCap(host);
  if (cap?.rtkPlugin) {
    await dropGeneratedHook(host, options);
    if (!options.dryRun && !options.quiet && options.verbose)
      console.log('  🗜️ RTK — the Tersio plugin owns the rewrite');
    return existsSync(rtkBin);
  }
  const agent = cap?.rtkAgent;
  if (!agent) return false;
  if (options.dryRun) {
    if (!options.quiet && options.verbose) console.log(`  🗜️ RTK — would bind ${host}`);
    return true;
  }
  if (!options.quiet && options.verbose) console.log(`  🗜️ RTK — bound to ${host}`);
  try {
    await init(rtkBin, agent);
  } catch (e) {
    console.log(`  [warn] could not wire rtk → ${host}: ${shortError(e)}`);
    console.log(`  [hint] Manual: rtk init -g --agent ${agent}`);
    return false;
  }
  return true;
}
