import {existsSync, promises as fs} from 'node:fs';
import {execFile, spawnSync} from 'node:child_process';
import path from 'node:path';
import {promisify} from 'node:util';
import {
    dryRun,
    getOmpAgentDir,
    getOmpPluginsDir,
    HOME,
    NPM_BIN,
    PACKAGE_NAME,
    PACKAGE_VERSION,
    readPluginsPackage,
    removeExtensionFromConfig,
    shortError,
    verbose,
} from './common.ts';
import {execNetwork, sayTagged} from './interactive.ts';
import {wireRtk} from './rtk-wiring.ts';
import {ensureTokenfoldRuntime} from '../extensions/shared/tokenfold-runtime.ts';
import {routedTokenfoldUpstreams} from '../extensions/shared/tokenfold-routes.ts';
import {TOKENFOLD_INSTALL_HINT} from '../extensions/tokenfold/index.ts';
import {
    ompAgentDir,
    readTextIfExists,
    resolveTokenfoldBinary,
    resolveHostBinary,
    resolveRtkBinary,
    RTK_INSTALL_DOCS,
    shimCommand,
} from '../extensions/shared/utils.ts';
import {tokenfoldProxyUrl, hostHasStaticProxyRoutes} from '../extensions/shared/tokenfold-proxy.ts';
import {readTokenfoldRoute} from '../extensions/shared/tokenfold-routing.ts';
import {runLatestUpdate} from './update.ts';
import {
    dropEmptyDirs,
    isObsoleteTreeFile,
    OPENCODE_ENTRY,
    dropSeparatePonytail,
    ownedRetiredFiles,
    PONYTAIL_PKG,
    syncPluginManifest,
    syncTreeFiles,
    TREE_FILES,
    treeFilesFor,
} from './manifest.ts';
import {detectHosts, hostExtensionsDir, ompPackageLink} from './hosts.ts';
import {opencodeConfigDir} from '../extensions/shared/host-caps.ts';
import {planOpencodeEntry} from './opencode-config.ts';
import {setClaudeRtkHook} from '../extensions/shared/claude-state.ts';
import {readRtkDefault} from '../extensions/shared/plugin-settings.ts';
import {repointTersioMcp, tersioMcpHosts, tersioMcpStale} from '../extensions/shared/mcp-config.ts';

type FixTarget = 'extensions' | 'registrations' | 'rtk' | 'ponytail' | 'cli' | 'service' | 'tokenfold' | 'mcp';
type FixRequest = FixTarget | 'all';

/** Pids of `opencode serve --service` processes whose service manager no longer tracks them. The orphan holds the managed port, so the next start exits 1. */
export function serviceOrphanPids(): string[] {
  const bin = resolveHostBinary('opencode', path.join(HOME, '.opencode', 'bin'));
  if (!bin) return [];
  const shim = shimCommand(bin, ['service', 'status']);
  let status = '';
  try {
    status = spawnSync(shim.cmd, shim.args, { encoding: 'utf8' }).stdout.trim().toLowerCase();
  } catch {
    return [];
  }
  if (serviceRunning(status)) return [];
  const grepShim = shimCommand('pgrep', ['-f', 'opencode serve --service']);
  let out = '';
  try {
    out = spawnSync(grepShim.cmd, grepShim.args, { encoding: 'utf8' }).stdout ?? '';
  } catch {
    return [];
  }
  // Only digits: the value comes from another process, and `process.kill` throws on anything else.
  return out
    .split(/[\s,]+/)
    .filter((line: string) => /^\d+$/.test(line.trim()))
    .map((line: string) => line.trim());
}

const execFileP = promisify(execFile);

/** Whether OpenCode reports its service running, and whether a serve process is alive. */
export async function serviceStateAsync(): Promise<{ status: string; live: boolean } | null> {
  const bin = resolveHostBinary('opencode', path.join(HOME, '.opencode', 'bin'));
  if (!bin) return null;
  const shim = shimCommand(bin, ['service', 'status']);
  let status = '';
  try {
    status = (await execFileP(shim.cmd, shim.args, { encoding: 'utf8' })).stdout.trim().toLowerCase();
  } catch {
    return null;
  }
  if (status === '') return null;
  let live = false;
  try {
    const grepShim = shimCommand('pgrep', ['-f', 'opencode serve --service']);
    const out = (await execFileP(grepShim.cmd, grepShim.args, { encoding: 'utf8' })).stdout ?? '';
    live = out.split(/[\s,]+/).some((line: string) => /^\d+$/.test(line.trim()));
  } catch {
    live = false;
  }
  return { status, live };
}

/** A running service reports its URL, so the word is only one of the answers. */
export function serviceRunning(status: string): boolean {
  return status === 'running' || status.startsWith('http://') || status.startsWith('https://');
}

/** Every obsolete file under `dest`, or an empty list. `treeFilesFor` is what the install writes. */
async function obsoleteFiles(dest: string, id: 'omp' | 'pi' | 'opencode' | 'pig'): Promise<string[]> {
  const keep = new Set(treeFilesFor(id));
  const owned = ownedRetiredFiles(dest);
  const out: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      const at = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(at, child);
        continue;
      }
      if (keep.has(child)) continue;
      if (isObsoleteTreeFile(child, id, owned)) out.push(child);
    }
  };
  await walk(dest, '');
  return out;
}

/** Obsolete top-level directories, empty or not: a debris name is a whole directory, so a repair must drop the directory, not only the files inside it. */
async function obsoleteDirs(dest: string, id: 'omp' | 'pi' | 'opencode' | 'pig'): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await fs.readdir(dest, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (isObsoleteTreeFile(entry.name, id)) out.push(entry.name);
  }
  return out;
}

// A written tree is the install for both hosts, so --fix restores it for whichever hosts have it.
const forHost = (id: string): readonly string[] => treeFilesFor(id as 'omp' | 'pi' | 'opencode' | 'pig');
// Older trees nested the entry; a repair under the old filter may have left it at the root, so remove both strays.
const scrubOpencodeEntry = async (dest: string): Promise<void> => {
  const foreign = [...ownedRetiredFiles(dest)].filter((rel) => rel === OPENCODE_ENTRY || rel.startsWith('opencode/'));
  for (const rel of foreign) {
    const target = path.join(dest, rel);
    if (dryRun) {
      sayTagged(`  [dry-run] would remove foreign ${target}`);
      continue;
    }
    await fs.rm(target, { force: true });
    sayTagged(`  [rm] foreign ${target}`);
  }
  if (!dryRun) await dropEmptyDirs(dest, foreign);
};
const ruleFile = (f: string): boolean => /^caveman\/rule.*\.md$/.test(f);

async function fixExtensionTrees(): Promise<void> {
  // The entry imports @opencode/plugin, which pi, pig and omp lack, so one shared filter keeps repairs out of their trees.
  for (const host of detectHosts()) {
    // The dsh bundle is the mounted tersio package, so a repair would read it as debris; refresh with `tersio install --host dsh`.
    if (host.id === 'dsh') continue;
    if (host.id === 'omp' && !ompAgentDir()) continue;
    const dest = hostExtensionsDir(host.id);
    // Repair a partly-present tree: a half-written one is this run's case, and it reads as "not installed".
    const present = forHost(host.id).filter((file) => existsSync(path.join(dest, file))).length;
    if (present === 0) {
      if (host.id !== 'opencode') await scrubOpencodeEntry(dest);
      continue;
    }
    await fs.mkdir(dest, { recursive: true });
    const missing = await syncTreeFiles(dest, forHost(host.id), { dryRun, verbose });
    for (const from of missing) sayTagged(`  [warn] bundled source missing: ${from}`);
    // Writing the current tree repairs stale and missing at once; dropped debris needs removal, else it survives.
    const debris = (await obsoleteFiles(dest, host.id as 'omp' | 'pi' | 'opencode' | 'pig')).toSorted();
    for (const rel of debris) {
      const at = path.join(dest, ...rel.split('/'));
      if (dryRun) {
        sayTagged(`  [dry-run] would remove debris ${at}`);
        continue;
      }
      await fs.rm(at, { force: true });
      sayTagged(`  [rm] debris ${at}`);
    }
    if (!dryRun) await dropEmptyDirs(dest, debris);
    for (const rel of await obsoleteDirs(dest, host.id as 'omp' | 'pi' | 'opencode' | 'pig')) {
      const at = path.join(dest, ...rel.split('/'));
      if (dryRun) {
        sayTagged(`  [dry-run] would remove debris dir ${at}`);
        continue;
      }
      await fs.rm(at, { recursive: true, force: true });
      sayTagged(`  [rm] debris dir ${at}`);
    }
    if (host.id !== 'opencode') await scrubOpencodeEntry(dest);
    if (!dryRun) sayTagged(`  [ok] ${host.label} extension tree: ${dest}`);
  }
}

// On OpenCode the tree is inert without its entry in opencode.json, and the rtk plugin entry is redundant beside it.
async function fixOpencodeEntry(): Promise<void> {
  const configDir = opencodeConfigDir();
  const dir = path.join(configDir, 'plugins', 'tersio');
  const { file: configPath, raw, next } = await planOpencodeEntry(configDir, dir);
  // The loader resolves <pluginDir>/server.ts: an entry at the extensions root leaves a shim to a nested copy.
  const nested = path.join(dir, 'opencode');
  const staleNested = (await readTextIfExists(path.join(nested, 'server.ts'))) !== null;
  const missing = await syncTreeFiles(
    dir,
    TREE_FILES.filter((file) => !file.includes('/')),
    { dryRun, verbose },
  );
  if (missing.length) throw new Error(`OpenCode plugin source missing: ${missing.join(', ')}`);
  if (dryRun) {
    sayTagged(`  [dry-run] would register tersio in ${configPath} and remove the redundant rtk plugin entry`);
    return;
  }
  if (staleNested) await fs.rm(nested, { recursive: true, force: true });
  if (next !== raw) {
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, next, 'utf8');
    sayTagged(`  [ok] OpenCode plugin entry: ${configPath}`);
  }
  await fs.rm(path.join(configDir, 'plugins', 'rtk.ts'), { force: true });
}

async function fixExtensions(): Promise<void> {
  await fixExtensionTrees();

  // Register OpenCode only when the host is actually installed.
  if (detectHosts().some((host) => host.id === 'opencode' && host.installed)) {
    await fixOpencodeEntry();
  }
  const pluginsDir = getOmpPluginsDir();
  console.log('  Doctor --fix: restoring plugin extension files');
  const link = ompPackageLink();
  if (link) {
    sayTagged(`  [skip] the omp plugin is linked to ${link}; doctor writes nothing into a linked checkout`);
    return;
  }
  const pluginExtDir = path.join(pluginsDir, 'node_modules', '@krtclcdy', 'tersio', 'extensions');
  await fs.mkdir(pluginExtDir, { recursive: true });

  // Rule bodies are never overwritten: they can be newer upstream fetches.
  const missing = await syncTreeFiles(
    pluginExtDir,
    TREE_FILES,
    { dryRun, verbose },
    (file: string) => ruleFile(file) && existsSync(path.join(pluginExtDir, ...file.split('/'))),
  );
  for (const from of missing) sayTagged(`  [warn] bundled source missing: ${from}`);

  // omp loads this tree, so its debris is what doctor reports: the package tree, compared against every entry.
  const debris = (await obsoleteFiles(pluginExtDir, 'opencode')).toSorted();
  for (const rel of debris) {
    const at = path.join(pluginExtDir, ...rel.split('/'));
    if (dryRun) {
      sayTagged(`  [dry-run] would remove debris ${at}`);
      continue;
    }
    await fs.rm(at, { force: true });
    sayTagged(`  [rm] debris ${at}`);
  }
  if (!dryRun) await dropEmptyDirs(pluginExtDir, debris);
  for (const rel of await obsoleteDirs(pluginExtDir, 'opencode')) {
    const at = path.join(pluginExtDir, ...rel.split('/'));
    if (dryRun) {
      sayTagged(`  [dry-run] would remove debris dir ${at}`);
      continue;
    }
    await fs.rm(at, { recursive: true, force: true });
    sayTagged(`  [rm] debris dir ${at}`);
  }

  // A synced tree is not enough: omp loads only the entries its manifest names.
  await syncPluginManifest(path.dirname(pluginExtDir), { dryRun, verbose });

  // Writing is not atomic, so re-read rather than assume the tree is whole.
  if (dryRun) return;
  const stillMissing = TREE_FILES.filter((file) => !existsSync(path.join(pluginExtDir, ...file.split('/'))));
  if (stillMissing.length > 0) sayTagged(`  [fail] tree incomplete: ${stillMissing.join(', ')}`);
  else sayTagged(`  [ok] extension tree: ${TREE_FILES.length} files`);
}

async function fixRegistrations(agentDir: string, pluginsDir: string): Promise<void> {
  console.log('  Doctor --fix: repairing config.yml registrations');
  const configPath = path.join(agentDir, 'config.yml');
  if ((await readTextIfExists(configPath)) === null) {
    if (dryRun) sayTagged(`  [dry-run] would create ${configPath}`);
    else {
      await fs.mkdir(agentDir, { recursive: true });
      await fs.writeFile(configPath, 'extensions:\n', 'utf8');
    }
  }
  const extDir = path.join(agentDir, 'extensions');
  const ponytailExtPath = path.join(
    pluginsDir,
    'node_modules',
    '@dietrichgebert',
    'ponytail',
    'pi-extension',
    'index.js',
  );
  // A tree from before the fold still names `combo-toggle`; both lines name the same module.
  await removeExtensionFromConfig(configPath, path.join(extDir, 'combo', 'index.ts'), 'manifest-loaded combo', {
    dryRun,
    verbose,
  });
  await removeExtensionFromConfig(
    configPath,
    path.join(extDir, 'combo-toggle', 'index.ts'),
    'retired manifest-loaded combo',
    { dryRun, verbose },
  );
  await removeExtensionFromConfig(configPath, ponytailExtPath, 'manifest-loaded ponytail', { dryRun, verbose });
  await removeExtensionFromConfig(
    configPath,
    path.join(extDir, 'shared', 'mode-reinforcement.ts'),
    'retired mode reinforcement',
    { dryRun, verbose },
  );
  // The legacy rtk hook is gone or generated: its config line would name a missing module.
  if (!existsSync(path.join(extDir, 'rtk.ts')))
    await removeExtensionFromConfig(configPath, path.join(extDir, 'rtk.ts'), 'stale rtk hook', { dryRun, verbose });
  const pkgPath = path.join(pluginsDir, 'package.json');
  const pkg = await readPluginsPackage(pkgPath);
  // The exact version: a range lets npm install a release this CLI never wrote. A linked checkout takes no pin.
  if (!ompPackageLink() && pkg.dependencies[PACKAGE_NAME] !== PACKAGE_VERSION) {
    pkg.dependencies[PACKAGE_NAME] = PACKAGE_VERSION;
    if (dryRun) sayTagged(`  [dry-run] would register ${PACKAGE_NAME} in ${pkgPath}`);
    else {
      await fs.mkdir(pluginsDir, { recursive: true });
      await fs.writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
    }
  }
}

/** rtk ships its own binary and installer; the repair only re-binds the copy that is already here. */
async function fixRtk(): Promise<void> {
  const bin = resolveRtkBinary();
  if (!bin) throw new Error(`rtk is not installed — get it from ${RTK_INSTALL_DOCS}, then re-run`);
  console.log('  Doctor --fix: re-wiring RTK into the installed hosts');
  const installed = new Set(detectHosts().filter((host) => host.installed).map((host) => host.id));
  // OMP always runs: its step only drops the hook an old rtk init generated.
  const targets = (['omp', 'opencode', 'pi', 'pig', 'claude'] as const).filter(
    (id) => id === 'omp' || installed.has(id),
  );
  // Fail-open: a missing host wire must not fail the repair.
  for (const host of targets) await wireRtk(bin, host, { dryRun, verbose });
  // rtk init always writes Claude's hook; the stored preference decides whether it stays.
  if (!dryRun && targets.includes('claude') && !setClaudeRtkHook(readRtkDefault('claude')))
    sayTagged('  [warn] could not apply the rtk preference to Claude Code settings');
}

async function fixPonytail(pluginsDir: string): Promise<void> {
  // Ponytail rides inside tersio: drop the separate package an older install added, then reinstall tersio so its bundled copy is whole.
  console.log('  Doctor --fix: drop the separate Ponytail package');
  const link = ompPackageLink();
  const linkedSkip = `  [skip] the omp plugin is linked to ${link}; its bundled Ponytail is the checkout's own`;
  if (dryRun) {
    if (await dropSeparatePonytail(pluginsDir, true))
      sayTagged(`  [dry-run] would drop ${PONYTAIL_PKG} and its separate copy`);
    if (link) sayTagged(linkedSkip);
    else console.log(
      '  [dry-run] would write the plugin manifest, then run: npm install --no-audit --no-fund (in plugins dir)',
    );
    return;
  }
  await fs.mkdir(pluginsDir, { recursive: true });
  if (await dropSeparatePonytail(pluginsDir, false))
    console.log(`  [migrate] dropped ${PONYTAIL_PKG} (now bundled in tersio)`);
  if (link) {
    sayTagged(linkedSkip);
    return;
  }
  // The exact version: npm prunes a package the manifest does not list.
  const pkgPath = path.join(pluginsDir, 'package.json');
  const pkg = await readPluginsPackage(pkgPath);
  pkg.dependencies[PACKAGE_NAME] = PACKAGE_VERSION;
  await fs.writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  await execNetwork('Restoring bundled Ponytail', NPM_BIN, ['install', '--no-audit', '--no-fund'], {
    cwd: pluginsDir,
    timeout: 180000,
  }).catch((e) => {
    throw new Error(`bundled ponytail restore failed: ${(e as Error).message}`);
  });
}

async function fixCli(): Promise<void> {
  console.log('  Doctor --fix: updating CLI + add-ons');
  if (!(await runLatestUpdate())) throw new Error('the update did not complete — see the lines above');
}

/** OpenCode's manager can lose its daemonized serve process, so `stop` and `restart` cannot reach it: kill the orphan by pid, then start the service again. */
async function fixOpencodeService(): Promise<void> {
  const orphans = serviceOrphanPids();
  if (orphans.length === 0) {
    sayTagged('  [skip] no orphaned OpenCode serve process; the service answers');
    return;
  }
  for (const pid of orphans) {
    if (dryRun) {
      sayTagged(`  [dry-run] would stop the orphaned serve process (pid ${pid})`);
      continue;
    }
    try {
      process.kill(Number(pid), 'SIGTERM');
      sayTagged(`  [ok] stopped the orphaned serve process (pid ${pid})`);
    } catch (e) {
      sayTagged(`  [warn] pid ${pid} already gone: ${shortError(e)}`);
    }
  }
  if (dryRun) return;
  await new Promise((resolve) => setTimeout(resolve, 500));
  const bin = resolveHostBinary('opencode', path.join(HOME, '.opencode', 'bin'));
  if (!bin) {
    sayTagged('  [warn] opencode not found on PATH; start it with `opencode service start`');
    return;
  }
  const shim = shimCommand(bin, ['service', 'start']);
  await execNetwork('Starting the OpenCode service', shim.cmd, shim.args, { timeout: 60000 }).catch((e) => {
    throw new Error(`service start failed: ${shortError(e)}`);
  });
}

/** True when some agent's config points at the durable proxy; OMP's session transport needs none. A config that exists but cannot be read counts as routed. */
function durableProxyWanted(): boolean {
  return detectHosts().some((host) => {
    try {
      const route = readTokenfoldRoute(host.id);
      return route.routed || route.unreadable === true || hostHasStaticProxyRoutes(host.id);
    } catch {
      return true;
    }
  });
}

/** Reuse a healthy proxy or start one without interrupting other users. */
async function fixTokenfoldProxies(): Promise<void> {
  const bin = resolveTokenfoldBinary();
  if (!bin) throw new Error(`tokenfold is not installed — get it from ${TOKENFOLD_INSTALL_HINT}`);
  if (dryRun) {
    sayTagged(
      `  [dry-run] would reuse a healthy proxy or start one on ${tokenfoldProxyUrl()} without stopping existing proxies`,
    );
    return;
  }
  if (!durableProxyWanted()) {
    sayTagged(`  [ok] no agent routes through the shared Tokenfold proxy (${tokenfoldProxyUrl()}); OMP sessions compress in their own Tokenfold child`);
    return;
  }
  const needs = routedTokenfoldUpstreams();
  if (needs.conflict) throw new Error(needs.conflict);
  if (needs.unknown.length > 0)
    sayTagged(
      `  [warn] no original endpoint recorded for ${needs.unknown.join(', ')}; the proxy uses its saved or public upstream. If that agent used a custom URL, turn Tokenfold off, set the URL again, then turn it on`,
    );
  const result = await ensureTokenfoldRuntime(bin, needs.upstreams);
  if (!result.ok) throw new Error(result.detail);
  sayTagged(`  [ok] ${result.detail}`);
}

/**
 * Points every existing Tersio MCP entry at this CLI. Never adds one: `install` asks, and a
 * server the user switched off must stay off — this only fixes the path a stale entry carries.
 */
async function fixMcp(): Promise<void> {
  const stale = tersioMcpHosts().filter((host) => tersioMcpStale(host));
  if (stale.length === 0) {
    console.log('  Doctor --fix: MCP entries already point at this CLI');
    return;
  }
  if (dryRun) {
    sayTagged(`  [dry-run] would repoint the Tersio MCP entry for: ${stale.join(', ')}`);
    return;
  }
  const failed = stale.filter((host) => !repointTersioMcp(host));
  if (failed.length > 0) throw new Error(`could not rewrite the entry for: ${failed.join(', ')}`);
  sayTagged(`  [ok] MCP entries repointed for: ${stale.join(', ')}`);
}

async function runDoctorRepairs(targets: FixRequest[]): Promise<string[]> {
  const all = targets.includes('all');
  const want = (t: FixTarget): boolean => all || targets.includes(t);
  if (dryRun) console.log('Preview — no changes will be written.\n');
  const failed: string[] = [];
  const attempt = async (label: string, work: () => Promise<void>): Promise<void> => {
    try {
      await work();
      if (!dryRun) sayTagged(`  [ok] ${label}`);
    } catch (e) {
      failed.push(label);
      sayTagged(`  [fail] ${label}: ${((e as Error).message || '').slice(0, 200)}`);
    }
  };
  if (want('extensions')) await attempt('extensions', fixExtensions);
  if (want('registrations'))
    await attempt('registrations', () => fixRegistrations(getOmpAgentDir(), getOmpPluginsDir()));
  if (want('rtk')) await attempt('rtk', () => fixRtk());
  if (want('ponytail')) await attempt('ponytail', () => fixPonytail(getOmpPluginsDir()));
  if (want('cli')) await attempt('cli', fixCli);
  if (want('tokenfold')) await attempt('tokenfold', fixTokenfoldProxies);
  if (want('mcp')) await attempt('mcp', fixMcp);
  if (want('service')) await attempt('opencode service', fixOpencodeService);
  return failed;
}

if (process.argv.at(-1) === '--dashboard-repair' && process.send) {
  void runDoctorRepairs(['extensions', 'registrations', 'ponytail']).then(
    (failed) => {
      if (process.connected) {
        process.send?.(failed, () => {
          if (process.connected) process.disconnect?.();
        });
      }
    },
    (error: unknown) => {
      console.error(error);
      process.exitCode = 1;
      if (process.connected) process.disconnect?.();
    },
  );
}

export { runDoctorRepairs };
export type { FixRequest, FixTarget };
