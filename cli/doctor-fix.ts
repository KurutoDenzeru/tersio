import { existsSync, promises as fs } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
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
  shimCommand,
  verbose,
} from './common.ts';
import { execNetwork, sayTagged } from './interactive.ts';
import { wireRtk } from './rtk-wiring.ts';
import { ensureHeadroomRuntime } from '../extensions/shared/headroom-runtime.ts';
import { HEADROOM_INSTALL_HINT } from '../extensions/headroom/index.ts';
import {
  readTextIfExists,
  ompAgentDir,
  resolveHeadroomBinary,
  resolveHostBinary,
  resolveRtkBinary,
  RTK_INSTALL_DOCS,
} from '../extensions/shared/utils.ts';
import { headroomProxyUrl } from '../extensions/shared/headroom-proxy.ts';
import { runLatestUpdate } from './update.ts';
import {
  isObsoleteTreeFile,
  OPENCODE_ENTRY,
  PONYTAIL_PKG,
  syncPluginManifest,
  syncTreeFiles,
  TREE_FILES,
  treeFilesFor,
} from './manifest.ts';
import { detectHosts, hostExtensionsDir } from './hosts.ts';
import { opencodeConfigDir } from '../extensions/shared/host-caps.ts';
import { findTopLevelKey, spliceTopLevelKey } from '../extensions/shared/jsonc-edit.ts';

type FixTarget = 'extensions' | 'registrations' | 'rtk' | 'ponytail' | 'cli' | 'service' | 'headroom';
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

/** Whether OpenCode reports its service running, and whether a serve process is alive. */
export function serviceState(): { status: string; live: boolean } | null {
  const bin = resolveHostBinary('opencode', path.join(HOME, '.opencode', 'bin'));
  if (!bin) return null;
  const shim = shimCommand(bin, ['service', 'status']);
  let status = '';
  try {
    status = spawnSync(shim.cmd, shim.args, { encoding: 'utf8' }).stdout.trim().toLowerCase();
  } catch {
    return null;
  }
  if (status === '') return null;
  let live = false;
  try {
    const grepShim = shimCommand('pgrep', ['-f', 'opencode serve --service']);
    const out = spawnSync(grepShim.cmd, grepShim.args, { encoding: 'utf8' }).stdout ?? '';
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
      if (isObsoleteTreeFile(child, id)) out.push(child);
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
  for (const target of [path.join(dest, OPENCODE_ENTRY), path.join(dest, 'opencode')]) {
    if (!existsSync(target)) continue;
    if (dryRun) {
      sayTagged(`  [dry-run] would remove foreign ${target}`);
      continue;
    }
    await fs.rm(target, { recursive: true, force: true });
    sayTagged(`  [rm] foreign ${target}`);
  }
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
  const json = path.join(configDir, 'opencode.json');
  const jsonc = path.join(configDir, 'opencode.jsonc');
  if (existsSync(json) && existsSync(jsonc)) throw new Error('Both OpenCode config files exist; repair them manually');
  const configPath = existsSync(jsonc) ? jsonc : json;
  const raw = await fs.readFile(configPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '{}\n';
    throw error;
  });
  const parse = (text: string): Record<string, unknown> => {
    const stripped = text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (part) =>
      part.startsWith('"') ? part : ' ',
    ).replace(/"(?:\\.|[^"\\])*"|,\s*(?=[}\]])/g, (part) => part.startsWith('"') ? part : '');
    const value: unknown = JSON.parse(stripped);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a config object');
    return value as Record<string, unknown>;
  };
  let config: Record<string, unknown>;
  try {
    config = parse(raw);
  } catch {
    throw new Error(`Invalid OpenCode config: ${configPath}`);
  }
  if (config.plugins !== undefined && (!Array.isArray(config.plugins) || config.plugins.some((p) => typeof p !== 'string'))) {
    throw new Error(`Invalid OpenCode plugins: ${configPath}`);
  }
  const plugins = (config.plugins ?? []) as string[];
  const isRtk = (p: string): boolean => /[\\/]opencode[\\/]plugins[\\/]rtk\.ts$/.test(p);
  const kept = plugins.filter((p) => !isRtk(p));
  if (!kept.includes(dir)) kept.push(dir);
  let next = raw;
  if (config.plugins === undefined) {
    next = spliceTopLevelKey(raw, 'plugins', kept) ?? '';
  } else if (plugins.some(isRtk) || !plugins.includes(dir)) {
    const found = findTopLevelKey(raw, 'plugins');
    if (!found || raw[found.valueStart] !== '[') throw new Error(`Cannot edit OpenCode plugins: ${configPath}`);
    const tokens = /"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|[^\s]/gy;
    const entries: { start: number; end: number }[] = [];
    const commas: number[] = [];
    let pos = found.valueStart + 1;
    let closed = false;
    while (pos < raw.length) {
      if (/\s/.test(raw[pos]!)) { pos++; continue; }
      tokens.lastIndex = pos;
      const token = tokens.exec(raw);
      if (!token) break;
      pos = tokens.lastIndex;
      if (token[0].startsWith('//') || token[0].startsWith('/*')) continue;
      if (token[0] === ']') { closed = true; break; }
      if (token[0] === ',') { commas.push(token.index); continue; }
      if (!token[0].startsWith('"')) throw new Error(`Cannot edit OpenCode plugins: ${configPath}`);
      entries.push({ start: token.index, end: pos });
    }
    if (!closed || entries.length !== plugins.length) throw new Error(`Cannot edit OpenCode plugins: ${configPath}`);
    const edits: { start: number; end: number; text: string }[] = [];
    const registered = plugins.includes(dir);
    const survivors: number[] = [];
    for (let i = 0; i < plugins.length; i++) {
      const entry = entries[i]!;
      if (!isRtk(plugins[i]!)) survivors.push(i);
      else edits.push({ ...entry, text: '' });
    }
    for (const comma of commas) {
      const needed = survivors.slice(0, -1).some((i) => comma > entries[i]!.end - 1 && comma < entries[i + 1]!.start);
      if (!needed) edits.push({ start: comma, end: comma + 1, text: '' });
    }
    if (!registered) {
      const last = survivors.length ? entries[survivors.at(-1)!] : undefined;
      const at = last?.end ?? pos - 1;
      edits.push({ start: at, end: at, text: `${last ? ', ' : ''}${JSON.stringify(dir)}` });
    }
    for (const edit of edits.sort((a, b) => b.start - a.start)) next = next.slice(0, edit.start) + edit.text + next.slice(edit.end);
  }
  try {
    if (!isDeepStrictEqual(parse(next), { ...config, plugins: kept })) throw new Error('mismatch');
  } catch {
    throw new Error(`Cannot safely edit OpenCode config: ${configPath}`);
  }
  // The loader resolves <pluginDir>/server.ts: an entry at the extensions root leaves a shim to a nested copy.
  const nested = path.join(dir, 'opencode');
  const staleNested = (await readTextIfExists(path.join(nested, 'server.ts'))) !== null;
  const missing = await syncTreeFiles(dir, TREE_FILES.filter((file) => !file.includes('/')), { dryRun, verbose });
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
  const pkgPath = path.join(pluginsDir, 'package.json');
  const pkg = await readPluginsPackage(pkgPath);
  // The exact version: a range lets npm install a release this CLI never wrote.
  if (pkg.dependencies[PACKAGE_NAME] !== PACKAGE_VERSION) {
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
  const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
  const targets: Array<'omp' | 'pi' | 'pig' | 'opencode' | 'claude'> = ['omp'];
  if (existsSync(path.join(home, '.config', 'opencode', 'plugins', 'tersio'))) targets.push('opencode');
  if (existsSync(path.join(home, '.pi', 'agent', 'extensions'))) targets.push('pi');
  if (existsSync(path.join(home, '.pig', 'agent', 'extensions'))) targets.push('pig');
  if (existsSync(path.join(home, '.claude', 'settings.json'))) targets.push('claude');
  // Fail-open: a missing host wire must not fail the repair.
  for (const host of targets) await wireRtk(bin, host, { dryRun, verbose });
}

async function fixPonytail(pluginsDir: string): Promise<void> {
  // Ponytail rides inside tersio now. The old dependency made a host list it as a second plugin, so the repair drops the entry, the override, and the sibling copy the host still discovers.
  console.log('  Doctor --fix: drop the separate Ponytail package');
  await fs.mkdir(pluginsDir, { recursive: true });
  const pkgPath = path.join(pluginsDir, 'package.json');
  const pkg = await readPluginsPackage(pkgPath);
  pkg.dependencies[PACKAGE_NAME] = PACKAGE_VERSION;
  const hadEntry = PONYTAIL_PKG in pkg.dependencies;
  delete pkg.dependencies[PONYTAIL_PKG];
  if (typeof pkg.overrides === 'object' && pkg.overrides !== null) {
    const overrides = { ...(pkg.overrides as Record<string, string>) };
    delete overrides[PONYTAIL_PKG];
    if (Object.keys(overrides).length === 0) delete pkg.overrides;
    else pkg.overrides = overrides;
  }
  const sibling = path.join(pluginsDir, 'node_modules', '@dietrichgebert', 'ponytail');
  if (dryRun) {
    if (hadEntry) sayTagged(`  [dry-run] would drop ${PONYTAIL_PKG} from ${pkgPath}, and ${sibling} when present`);
    console.log(
      '  [dry-run] would write the plugin manifest, then run: npm install --no-audit --no-fund (in plugins dir)',
    );
    return;
  }
  if (hadEntry) console.log(`  [migrate] dropped ${PONYTAIL_PKG} (now bundled in tersio)`);
  await fs.writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  await fs.rm(sibling, { recursive: true, force: true }).catch(() => undefined);
  await execNetwork('Restoring bundled Ponytail', NPM_BIN, ['install', '--no-audit', '--no-fund'], {
    cwd: pluginsDir,
    timeout: 180000,
  }).catch((e) => {
    throw new Error(`bundled ponytail restore failed: ${(e as Error).message}`);
  });
}

/** The decisive line of a failed command, so one [warn] line carries the reason. */
function shortError(e: unknown): string {
  return ((e as Error & { stderr?: string }).stderr || (e as Error).message || '').trim().slice(0, 200);
}

async function fixCli(): Promise<void> {
  console.log('  Doctor --fix: updating CLI + add-ons');
  await runLatestUpdate();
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

/** Reuse a healthy proxy or start one without interrupting other users. */
async function fixHeadroomProxies(): Promise<void> {
  const bin = resolveHeadroomBinary();
  if (!bin) throw new Error(`headroom is not installed — get it from ${HEADROOM_INSTALL_HINT}`);
  if (dryRun) {
    sayTagged(`  [dry-run] would reuse a healthy proxy or start one on ${headroomProxyUrl()} without stopping existing proxies`);
    return;
  }
  const result = await ensureHeadroomRuntime(bin);
  if (!result.ok) throw new Error(result.detail);
  sayTagged(`  [ok] ${result.detail}`);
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
  if (want('registrations')) await attempt('registrations', () => fixRegistrations(getOmpAgentDir(), getOmpPluginsDir()));
  if (want('rtk')) await attempt('rtk', () => fixRtk());
  if (want('ponytail')) await attempt('ponytail', () => fixPonytail(getOmpPluginsDir()));
  if (want('cli')) await attempt('cli', fixCli);
  if (want('headroom')) await attempt('headroom', fixHeadroomProxies);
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
