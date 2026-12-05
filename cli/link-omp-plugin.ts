// Build step: keep OMP loading this checkout. A maintenance pass (`omp plugin upgrade`,
// `tersio install`, `tersio doctor --fix`) swaps the plugin for the registry copy, so every
// build restores the link instead of guarding each command that can break it.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { shimCommand } from './common.ts';
import { findPackageRoot, ompPluginsDir, resolveHostBinary } from '../extensions/shared/utils.ts';

const root = findPackageRoot(dirname(fileURLToPath(import.meta.url)));
const pluginsDir = ompPluginsDir();
// No OMP on this machine (CI included) and no plugin host means nothing to link. A packaged
// source tree (AUR, tarball) has no .git: linking it would leave the plugin on a directory the
// packager deletes.
const omp = resolveHostBinary('omp');
if (omp && existsSync(join(root, '.git')) && pluginsDir && existsSync(`${pluginsDir}/package.json`)) {
  const shim = shimCommand(omp, ['plugin', 'link', root]);
  try {
    execFileSync(shim.cmd, shim.args, { stdio: 'inherit', timeout: 120_000 });
  } catch {
    console.warn(`[link-omp] could not link ${root}; run: omp plugin link ${root}`);
  }
}
