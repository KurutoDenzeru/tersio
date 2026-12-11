// Build step: keep OMP loading this checkout. A maintenance pass (`omp plugin upgrade`,
// `tersio install`, `tersio doctor --fix`) swaps the plugin for the registry copy, so every
// build restores the link instead of guarding each command that can break it.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { shimCommand } from './common.ts';
import { findPackageRoot, ompPluginsDir, resolveHostBinary } from '../extensions/shared/utils.ts';
import { repointTersioMcp, tersioMcpHosts, tersioMcpStale } from '../extensions/shared/mcp-config.ts';

const root = findPackageRoot(dirname(fileURLToPath(import.meta.url)));
const pluginsDir = ompPluginsDir();
// No OMP on this machine (CI included) and no plugin host means nothing to link. A packaged
// source tree (AUR, tarball) has no .git: linking it would leave the plugin on a directory the
// packager deletes.
const omp = resolveHostBinary('omp');
let linked = false;
if (omp && existsSync(join(root, '.git')) && pluginsDir && existsSync(`${pluginsDir}/package.json`)) {
  const shim = shimCommand(omp, ['plugin', 'link', root]);
  try {
    execFileSync(shim.cmd, shim.args, { stdio: 'inherit', timeout: 120_000 });
    linked = true;
  } catch {
    console.warn(`[link-omp] could not link ${root}; run: omp plugin link ${root}`);
  }
}

// The MCP entry is a second copy of the same decision, so it moves only after the link did: a
// failed link must leave the entry alone, or OMP would load the registry copy while its MCP
// server runs this checkout.
if (linked) {
  for (const host of tersioMcpHosts()) {
    try {
      if (tersioMcpStale(host) && !repointTersioMcp(host)) console.warn(`[link-omp] could not repoint the Tersio MCP entry for ${host}`);
    } catch (error) {
      console.warn(`[link-omp] could not repoint the Tersio MCP entry for ${host}: ${(error as Error).message}`);
    }
  }
}
