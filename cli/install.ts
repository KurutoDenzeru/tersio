// cli/install.ts — install flow and all setup steps.
import {existsSync, promises as fs} from 'node:fs';
import path from 'node:path';
import type {InstallOptions, WriteOptions} from './common.ts';
import {
    applyUpdate,
    args,
    assumeYes,
    BUN_BIN,
    cavemanDefaultFlag,
    codegraphDefaultFlag,
    codegraphSyncFlag,
    COMBO_PRESET_MODES,
    comboDefaultFlag,
    command,
    currency,
    dashboardExport,
    dashboardPort,
    debug,
    dryRun,
    ensurePonytailConfigValue,
    execP,
    getOmpAgentDir,
    getOmpPluginsDir,
    headroomDefaultFlag,
    HOME,
    IS_WINDOWS,
    NPM_BIN,
    OMP_BIN,
    PACKAGE_NAME,
    PACKAGE_VERSION,
    parseJsonObject,
    ponytailDefaultFlag,
    profileFlagsGiven,
    pstackDefaultFlag,
    readPluginsPackage,
    rtkDefaultFlag,
    verbose,
    writeIfChanged,
    yes,
} from './common.ts';
import {
    askInteractiveChoice,
    askInteractiveConfirm,
    closeRL,
    execNetwork,
    sayTagged,
    tty,
    withInteractiveSpinner,
} from './interactive.ts';
import {printWelcome} from './banner.ts';
import {checkForUpdate, newerThan, runLatestUpdate} from './update.ts';
import {runUninstall} from './uninstall.ts';
import {claudeLocalMarketplaceRoot, claudeLocalPluginFiles} from '../extensions/shared/claude-plugin.ts';
import {
    CLAUDE_MARKETPLACE_NAME,
    CLAUDE_PLUGIN_ID,
    installedClaudePlugin,
    setClaudeRtkHook,
} from '../extensions/shared/claude-state.ts';
import {runDoctor} from './doctor.ts';
import {runDashboard} from './dashboard.ts';
import {wireRtk} from './rtk-wiring.ts';
import {
    findPackageRoot,
    homeDir,
    piAgentDir,
    pigAgentDir,
    readTextIfExists,
    resolveCodexBinary,
    resolveHeadroomBinary,
    resolveHostBinary,
    resolveRtkBinary,
    RTK_INSTALL_DOCS,
    shimCommand,
} from '../extensions/shared/utils.ts';
import {patchState} from '../extensions/shared/state.ts';
import {CAVEMAN_PIN} from './upstream.ts';
import {headroomHostSupported, headroomProxyUrl} from '../extensions/shared/headroom-proxy.ts';
import {
    ensureTersioMcp,
    repointTersioMcp,
    tersioMcpConfigured,
    tersioMcpSupported,
} from '../extensions/shared/mcp-config.ts';
import {ensureHeadroomRuntime, headroomFitsMachine} from '../extensions/shared/headroom-runtime.ts';
import {resolveCodeGraphLibrary} from '../extensions/codegraph/shared.ts';
import {disableCodeGraphTelemetry, installCodeGraphBundle} from '../extensions/codegraph/install.ts';
import {headroomRoutePreflight, headroomRouteUpstreams, routeHostOn} from '../extensions/shared/headroom-routes.ts';
import type {HostDefaultField, Profile} from './profile.ts';
import {formatCliStatus, saveHostDefaults, storedProfile, storedProfileSync, writePluginSettings} from './profile.ts';
import {OMP_SESSION_HEADROOM_NOTE} from './modes.ts';
import type {CodegraphSyncMode} from '../extensions/shared/plugin-settings.ts';
import {
    codegraphReachable,
    readRtkDefault,
    supportsCodegraph,
    tersioSettingsFile,
} from '../extensions/shared/plugin-settings.ts';
import {linkCodeGraphCli} from './codegraph-bundle.ts';
import {
    EXT_DIR,
    filesUnder,
    PI_PONYTAIL_FILES,
    PI_RTK_MANIFEST,
    PONYTAIL_BUNDLE_FILES,
    PONYTAIL_DIR,
    PONYTAIL_PKG,
    reapObsoleteTreeDirs,
    rootFiles,
    sourcePath,
    syncPluginManifest,
    syncTreeFiles,
} from './manifest.ts';
import type {HostEntry} from './hosts.ts';
import {
    detectHosts,
    dshCliProfiles,
    dshDesktopProfilePresent,
    dshHome,
    dshPresent,
    dshProfileBundles,
    dshRunner,
    hostOptions,
    parseHostArg,
    pigTersioSource,
    piTersioSource,
    writeDshMcpCommand,
} from './hosts.ts';
import type {HostId} from '../extensions/shared/host-caps.ts';
import {hostCap, opencodeConfigDir} from '../extensions/shared/host-caps.ts';
import {
    CODEX_MARKETPLACE_NAME,
    CODEX_PLUGIN_ID,
    codexHome,
    codexHookCommand,
    codexLocalMarketplaceRoot,
    codexLocalPluginFiles,
    codexPluginInstalled,
    codexPromptFiles,
    codexPromptsDir,
    codexUserHooksFile,
    ensureCodexUserHook,
    installedCodexPlugin,
} from '../extensions/shared/codex-plugin.ts';
import {codexPackagedPluginDir} from '../extensions/shared/codex-state.ts';

/** The install report's bands, named the way the Quick Start canvas names them. */
type ReportBand = 'modes' | 'config' | 'optional';
const BAND_TITLES: Record<ReportBand, string> = {
  config: 'Configuration',
  modes: 'Default Feedback',
  optional: 'Optional Feedback',
};
const BAND_ORDER: readonly ReportBand[] = ['config', 'modes', 'optional'];

/** Lines held back while a run reports, so the steps read in the canvas's bands instead of install order. */
let collected: Array<{ band: ReportBand; line: string }> | null = null;

function reportLine(band: ReportBand, line: string): void {
  // A run that is not collecting (pi, pig, codex, claude, dsh) prints its lines at once, as before.
  if (collected) collected.push({ band, line });
  else console.log(line);
}

/** Group the held lines under their band titles: one heading per band that has members, in canvas order. */
function flushReport(): void {
  const lines = collected ?? [];
  collected = null;
  for (const band of BAND_ORDER) {
    const members = lines.filter((entry) => entry.band === band);
    if (members.length === 0) continue;
    console.log(`  ${BAND_TITLES[band]}`);
    for (const entry of members) console.log(`    ${entry.line}`);
  }
}

async function stepPonytail(pluginsDir: string, options: InstallOptions): Promise<void> {
  // Ponytail rides inside this package now. An older install carried it as its own dependency, which a host then listed as a second plugin, so drop that entry and its sibling copy.
  if (!options.quiet) reportLine('modes', '🧠 Ponytail — bundled in this plugin');
  const pkgPath = path.join(pluginsDir, 'package.json');
  const pkg = await readPluginsPackage(pkgPath);
  let migrated = false;
  if (PONYTAIL_PKG in pkg.dependencies) {
    delete pkg.dependencies[PONYTAIL_PKG];
    migrated = true;
  }
  const overrides: Record<string, string> =
    typeof pkg.overrides === 'object' && pkg.overrides !== null ? { ...(pkg.overrides as Record<string, string>) } : {};
  if (PONYTAIL_PKG in overrides) {
    delete overrides[PONYTAIL_PKG];
    if (Object.keys(overrides).length === 0) delete pkg.overrides;
    else pkg.overrides = overrides;
    migrated = true;
  }
  if (options.dryRun) {
    if (migrated && verbose && !options.quiet) sayTagged(`  [dry-run] would drop ${PONYTAIL_PKG} from ${pkgPath}`);
  } else if (migrated) {
    await fs.writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
    if (!options.quiet) console.log(`  [migrate] dropped ${PONYTAIL_PKG} (now bundled in tersio)`);
  }

  // A host discovers every package in node_modules, so the old sibling would still be listed.
  const sibling = path.join(pluginsDir, 'node_modules', '@dietrichgebert', 'ponytail');
  if (options.dryRun) {
    if (existsSync(sibling) && verbose && !options.quiet) sayTagged(`  [dry-run] would remove ${sibling}`);
  } else if (existsSync(sibling)) {
    await fs.rm(sibling, { recursive: true, force: true });
    if (!options.quiet) console.log('  [migrate] removed the separate ponytail package');
  }

  await ensurePonytailConfigValue('defaultMode', 'off', options);
  // hideStatus=true keeps the upstream ponytail bar hidden; combo owns the bar.
  await ensurePonytailConfigValue('hideStatus', true, options);
}

// Registers the package so OMP lists it under Settings → Plugins.
/** Update omp-plugins.lock.json so `omp plugin doctor` sees no version drift after an update. */
async function syncOmpPluginLock(pluginsDir: string, pkgName: string, version: string): Promise<void> {
  const lockPath = path.join(pluginsDir, 'omp-plugins.lock.json');
  try {
    const raw = await readTextIfExists(lockPath);
    if (!raw) return;
    const data = JSON.parse(raw) as Record<string, unknown>;
    const plugins = (data.plugins && typeof data.plugins === 'object' ? data.plugins : {}) as Record<string, unknown>;
    const existing =
      plugins[pkgName] && typeof plugins[pkgName] === 'object' ? (plugins[pkgName] as Record<string, unknown>) : null;
    if (existing) {
      if (existing.version === version) return;
      existing.version = version;
    } else {
      plugins[pkgName] = { version, enabledFeatures: null, enabled: true };
    }
    data.plugins = plugins;
    await fs.writeFile(lockPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  } catch {
    /* lockfile update is best-effort; a missing or unparseable file is left alone */
  }
}

async function stepSelfPlugin(pluginsDir: string, options: InstallOptions): Promise<boolean> {
  if (!options.quiet) reportLine('config', '🧩 Tersio — plugin registered');
  const pkgPath = path.join(pluginsDir, 'package.json');
  const pkg = await readPluginsPackage(pkgPath);
  let migrated = false;
  for (const legacy of ['oh-my-pi-token-saver', 'tersio-omp']) {
    if (legacy in pkg.dependencies) {
      delete pkg.dependencies[legacy];
      migrated = true;
      if (!options.dryRun && !options.quiet) sayTagged(`  [migrate] dropped legacy ${legacy} dependency`);
    }
  }

  if (options.dryRun) {
    if (verbose && !options.quiet) sayTagged(`  [dry-run] would add ${PACKAGE_NAME}@${PACKAGE_VERSION} to ${pkgPath}`);
    if (verbose && !options.quiet)
      sayTagged(`  [dry-run] would run: npm install --no-audit --no-fund (in ${pluginsDir})`);
    return false;
  }

  // A stale pin under a matching node_modules is the drift `omp plugin doctor` reports, so both
  // sides have to agree before this can skip the install.
  if (!options.reinstall) {
    const installedPkgRaw = await readTextIfExists(path.join(pluginsDir, 'node_modules', PACKAGE_NAME, 'package.json'));
    const installed = parseJsonObject<{ version?: string }>(installedPkgRaw)?.version;
    if (installed === PACKAGE_VERSION && pkg.dependencies[PACKAGE_NAME] === PACKAGE_VERSION) {
      debug(`${PACKAGE_NAME} already installed at v${PACKAGE_VERSION}; skipping npm install`);
      if (migrated) await fs.writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
      await syncOmpPluginLock(pluginsDir, PACKAGE_NAME, PACKAGE_VERSION);
      return true;
    }
  }

  // The exact version: a range lets npm install a release this CLI never wrote.
  pkg.dependencies[PACKAGE_NAME] = PACKAGE_VERSION;

  await fs.mkdir(pluginsDir, { recursive: true });
  await fs.writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');

  try {
    await execNetwork('Installing Tersio plugin dependencies', NPM_BIN, ['install', '--no-audit', '--no-fund'], {
      cwd: pluginsDir,
      timeout: 180000,
    });
  } catch {
    try {
      await execNetwork('Installing Tersio plugin dependencies', BUN_BIN, ['install'], {
        cwd: pluginsDir,
        timeout: 180000,
      });
    } catch (e) {
      sayTagged(`  [fail] Could not install ${PACKAGE_NAME} into plugins dir: ${(e as Error).message}`);
      sayTagged(
        `  [hint] Manual: cd ~/.omp/plugins && npm install ${PACKAGE_NAME}@^${PACKAGE_VERSION} --save --no-audit --no-fund`,
      );
      return false;
    }
  }

  const installedPkg = path.join(pluginsDir, 'node_modules', PACKAGE_NAME, 'package.json');
  if ((await readTextIfExists(installedPkg)) === null) {
    sayTagged(`  [warn] ${PACKAGE_NAME} not found in plugins/node_modules after install`);
    return false;
  }
  await syncOmpPluginLock(pluginsDir, PACKAGE_NAME, PACKAGE_VERSION);
  debug('tersio listed in OMP plugins');
  return true;
}

function shortError(e: unknown): string {
  return ((e as Error & { stderr?: string }).stderr || (e as Error).message || '').trim().slice(0, 200);
}

const RETIRED_OMP_AGENT_DIRS = [
  'caveman-session',
  'rtk-session',
  'rtk-filter',
  'combo-toggle',
  'tersio-commands',
  'ai-addons-updater',
  'shared',
  'lib',
];

/** Drop the copies an older OMP install left in the agent tree, keeping rtk's `rtk.ts`. */
async function stepRetireAgentCopies(extDir: string, options: InstallOptions): Promise<void> {
  const stale = RETIRED_OMP_AGENT_DIRS.filter((dir) => existsSync(path.join(extDir, dir)));
  // Nothing retired is the normal case, so it stays silent; only a real sweep gets a line.
  if (stale.length > 0) {
    if (!options.quiet) console.log(`  🧹 Retired agent copies — remove ${stale.join(', ')}`);
    if (options.dryRun) {
      if (verbose) sayTagged(`  [dry-run] would remove ${stale.map((d) => path.join(extDir, d)).join(', ')}`);
    } else {
      await Promise.all(stale.map((dir) => fs.rm(path.join(extDir, dir), { recursive: true, force: true })));
    }
  }
  // A retired tree can also be one this build never writes, such as the updater's old extension dir.
  await reapObsoleteTreeDirs(extDir, options);
}

// The binary is machine-wide; hosts without a hook only rebind. `tersio update` still refreshes it.
/** Upstream's own quick installs: the curl script for macOS/Linux, winget for Windows. */
const RTK_INSTALL_SH = 'curl -fsSL https://raw.githubusercontent.com/rtk-ai/rtk/master/install.sh | sh';
const RTK_INSTALL_WINGET = [
  'install',
  '--id',
  'rtk-ai.rtk',
  '--exact',
  '--silent',
  '--accept-package-agreements',
  '--accept-source-agreements',
];

function rtkInstallRoute(): { cmd: string; args: string[]; label: string; display: string } {
  if (IS_WINDOWS)
    return {
      cmd: 'winget',
      args: RTK_INSTALL_WINGET,
      label: 'winget',
      display: `winget ${RTK_INSTALL_WINGET.join(' ')}`,
    };
  // The script installs to ~/.local/bin, which resolveRtkBinary now checks even when PATH has not caught up.
  return { cmd: 'sh', args: ['-c', RTK_INSTALL_SH], label: 'the rtk installer', display: RTK_INSTALL_SH };
}

/** rtk is core to every mode Tersio ships, so a missing binary is installed, not offered. */
async function installRtk(options: InstallOptions): Promise<string | null> {
  const route = rtkInstallRoute();
  if (!options.quiet) console.log(`  RTK — not installed; running ${route.label}`);
  try {
    await execP(route.cmd, route.args, { timeout: 120_000 });
  } catch (e) {
    sayTagged(`  [warn] ${route.label} failed: ${shortError(e)}`);
    return null;
  }
  const installed = resolveRtkBinary();
  if (!installed) return null;
  // rtk's hook calls the bare name, so a directory Tersio can reach but the shell cannot is still a dead hook.
  const dir = path.dirname(installed);
  if (!(process.env.PATH ?? '').split(path.delimiter).includes(dir)) {
    sayTagged(`  [note] rtk landed in ${dir}, which is not on PATH yet — the agent's hook needs it`);
    sayTagged(`  [hint] add it, then restart the agent: export PATH="${dir}:$PATH"  (in ~/.zshrc or ~/.bashrc)`);
  }
  return installed;
}

async function stepRtk(options: InstallOptions, target: HostId = 'omp'): Promise<void> {
  let found = resolveRtkBinary();
  if (applyUpdate && !dryRun && found) {
    try {
      const updated = await installRtk(options);
      if (updated) {
        found = updated;
        sayTagged('  RTK — updated to the latest release');
        // If a stale binary remains in ~/.bun/bin shadowing ~/.local/bin, clean it up only if the local binary is confirmed.
        const bunBinRtk = path.join(homeDir(), '.bun', 'bin', IS_WINDOWS ? 'rtk.exe' : 'rtk');
        const localBinRtk = path.join(homeDir(), '.local', 'bin', IS_WINDOWS ? 'rtk.exe' : 'rtk');
        if (existsSync(localBinRtk) && bunBinRtk !== localBinRtk && existsSync(bunBinRtk)) {
          try {
            await fs.unlink(bunBinRtk);
          } catch {
            /* ignore if unable to unlink */
          }
        }
        found = (existsSync(localBinRtk) ? localBinRtk : null) ?? resolveRtkBinary() ?? updated;
      }
    } catch (e) {
      sayTagged(`  [warn] RTK update failed: ${shortError(e)} — update manually with: ${rtkInstallRoute().display}`);
    }
  } else if (!found && !options.dryRun) {
    found = await installRtk(options);
  }
  if (!found) {
    if (!options.quiet) {
      if (options.dryRun) console.log(`  [dry-run] would install rtk with: ${rtkInstallRoute().display}`);
      else console.log(`  [skip] RTK is not installed — run: ${rtkInstallRoute().display}`);
      sayTagged(`  [hint] then re-run: tersio install --host ${target} (or see ${RTK_INSTALL_DOCS})`);
    }
    return;
  }
  const hostName = hostCap(target)?.label ?? target;
  // The path only under --verbose: a plain run stays free of real user paths.
  if (!options.quiet) reportLine('modes', `🗜️ RTK — bound to ${hostName}${verbose ? ` (${found})` : ''}`);
  await wireRtk(found, target, options);
}

// First entry is required; the rest are optional companions.
async function copySources(
  extDir: string,
  files: Array<[string, string]>,
  skipLabel: string,
  options: WriteOptions,
): Promise<boolean> {
  const src = await readTextIfExists(files[0][0]);
  if (!src) {
    if (!options.quiet && options.dryRun) sayTagged(`  [skip] ${skipLabel} not found in repo`);
    return false;
  }
  await writeIfChanged(path.join(extDir, files[0][1]), src, options);
  const rest = files.slice(1);
  const extras = await Promise.all(rest.map(([from]) => readTextIfExists(from)));
  for (let i = 0; i < rest.length; i++) {
    const extra = extras[i];
    if (extra) await writeIfChanged(path.join(extDir, rest[i][1]), extra, options);
  }
  return true;
}

async function stepSharedSessionState(extDir: string, options: WriteOptions): Promise<void> {
  if (!options.quiet) reportLine('config', '🔗 Shared session bridge');
  await copySources(extDir, filesUnder('shared'), 'shared/session-state.js', options);
}

async function stepRtkSession(extDir: string, options: WriteOptions): Promise<void> {
  if (!options.quiet && verbose) reportLine('modes', '🗜️ RTK session — session mode');
  await copySources(extDir, filesUnder('rtk'), 'rtk/session.ts', options);
}

// pi's built-in grep and glob never reach the bash hook, so this one filters their output.
async function stepRtkFilter(extDir: string, options: WriteOptions): Promise<void> {
  if (!options.quiet && verbose) reportLine('modes', '🗜️ RTK filter — tool output filtering');
  await copySources(extDir, filesUnder('rtk'), 'rtk/filter.ts', options);
}

// The install writes this build's bodies, which are the pinned ones. The updater pulls a newer published release, and the stamp says which release the installed body is.
const CAVEMAN_RULES: readonly string[] = [
  'rule.md',
  'rule-lite.md',
  'rule-megacave-lite.md',
  'rule-megacave-ultra.md',
  'rule-ultra.md',
  'rule-megacave.md',
];

async function stepCaveman(extDir: string, options: WriteOptions): Promise<void> {
  if (!options.quiet) reportLine('modes', '🪨 Caveman — session mode and rule bodies');
  const cavemanDir = path.join(extDir, 'caveman');
  if (!options.dryRun) await fs.mkdir(cavemanDir, { recursive: true });

  for (const name of CAVEMAN_RULES) {
    const rule = await readTextIfExists(sourcePath(`caveman/${name}`));
    if (rule === null) {
      console.log(`  [skip] Caveman ${name} unavailable`);
      continue;
    }
    await writeIfChanged(path.join(cavemanDir, name), rule, options);
  }
  if (!options.dryRun) patchState({ cavemanUpstream: { tag: CAVEMAN_PIN, at: Date.now() } });

  await copySources(
    extDir,
    filesUnder('caveman').filter(([, to]) => to.endsWith('.ts')),
    'caveman/index.ts',
    options,
  );

  // Renamed body: drop the stale copy an older install left behind.
  if (!options.dryRun) await fs.rm(path.join(cavemanDir, 'rule-wenyan.md'), { force: true });
}

async function stepTersioCommands(extDir: string, options: WriteOptions): Promise<void> {
  if (!options.quiet) reportLine('config', '⌨️ /tersio command');
  await copySources(extDir, filesUnder('commands'), 'commands/index.ts', options);
}

// omp loads no OpenCode entry, but its package ships one: the repair writes it, so the install does too.
async function stepPluginEntry(extDir: string, options: WriteOptions): Promise<void> {
  await copySources(extDir, rootFiles(), 'server.ts', options);
}

// pi records no first-token latency, so this stamps one into the row the dashboard reads.
async function stepTiming(extDir: string, options: WriteOptions): Promise<void> {
  await copySources(extDir, filesUnder('timing'), 'timing/index.ts', options);
}

async function stepCombo(extDir: string, options: InstallOptions): Promise<void> {
  if (!options.quiet) reportLine('modes', '🧩 Combo — preset switch');
  await copySources(extDir, filesUnder('combo'), 'combo/index.ts', options);
}

// The body is a Tersio fork of an upstream skill, so the install copies it and never fetches it.
async function stepPstack(extDir: string, options: InstallOptions): Promise<void> {
  if (!options.quiet) reportLine('optional', '🥔 pstack — the rigor mode');
  await copySources(extDir, filesUnder('pstack'), 'pstack/index.ts', options);
}

// The mode tracks the user's own Headroom install and never installs it: opt-in end to end.
async function stepHeadroom(extDir: string, options: InstallOptions): Promise<void> {
  if (!options.quiet) reportLine('optional', '🍃 Headroom — the token-saver mode');
  await copySources(extDir, filesUnder('headroom'), 'headroom/index.ts', options);
}

async function stepCodegraph(extDir: string, options: InstallOptions): Promise<void> {
  if (!options.quiet) reportLine('optional', '🕸️ CodeGraph — knowledge graph extension');
  await copySources(extDir, filesUnder('codegraph'), 'codegraph/index.ts', options);
}

// The model rides inside the shared trim-2 modules as embedded data; the install only copies files.
async function stepTrim2(extDir: string, options: InstallOptions): Promise<void> {
  await copySources(extDir, filesUnder('trim2'), 'trim2/index.ts', options);
}

// The tree ships no node_modules, so the ruleset rides along as files. Both hosts need the same six.
async function stepPonytailBundle(treeDir: string, options: InstallOptions): Promise<void> {
  const root = PONYTAIL_DIR;
  if (!existsSync(root)) {
    if (!options.quiet)
      console.log('  [skip] Ponytail package not found next to the CLI — OpenCode keeps the built-in text');
    return;
  }
  if (!options.quiet) console.log('  Ponytail — bundle the full ruleset for OpenCode');
  for (const rel of PONYTAIL_BUNDLE_FILES) {
    const src = path.join(root, ...rel.split('/'));
    let text: string;
    try {
      text = await fs.readFile(src, 'utf8');
    } catch {
      sayTagged(`  [fail] Ponytail bundle file missing: ${rel}`);
      return;
    }
    await writeIfChanged(path.join(treeDir, 'ponytail-bundle', ...rel.split('/')), text, options);
  }
}

// OpenCode loads imported .ts plugins from the config plugins dir, so a plain tree copy + one config entry is enough.
async function stepOpencode(options: InstallOptions): Promise<void> {
  const configDir = opencodeConfigDir();
  const dir = path.join(configDir, 'plugins', 'tersio');
  if (!options.quiet) console.log(`  🤖 OpenCode — write the plugin tree${verbose ? ` (${dir})` : ''}`);
  // Retire the `-session`/`-toggle` leftovers first: a rule body found in one still resolves.
  await stepRetireAgentCopies(dir, options);
  await stepSharedSessionState(dir, options);
  await copySources(dir, filesUnder('rtk'), 'rtk/session.ts', options);
  await stepRtkFilter(dir, options);
  await stepTiming(dir, options);
  await copySources(dir, filesUnder('caveman'), 'caveman/index.ts', options);
  await stepCombo(dir, options);
  await stepPstack(dir, options);
  await stepHeadroom(dir, options);
  await stepCodegraph(dir, options);
  await stepTrim2(dir, options);
  await copySources(dir, filesUnder('commands'), 'commands/index.ts', options);
  await stepPonytailBundle(dir, options);
  await copySources(dir, rootFiles(), 'server.ts', options);

  const configPath = path.join(configDir, 'opencode.json');
  let config: Record<string, unknown> = {};
  try {
    config = JSON.parse((await readTextIfExists(configPath)) ?? '{}') as Record<string, unknown>;
  } catch {
    return;
  }
  const plugins = Array.isArray(config.plugins) ? [...config.plugins] : [];
  // The tree ships the rtk rewrite, so its own plugin entry is redundant.
  const kept = plugins.filter((p) => typeof p !== 'string' || !/[\\/]opencode[\\/]plugins[\\/]rtk\.ts$/.test(p));
  if (!kept.includes(dir)) kept.push(dir);
  config.plugins = kept;
  if (!options.dryRun) {
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.rm(path.join(configDir, 'plugins', 'rtk.ts'), { force: true }).catch(() => {});
  }
  // The user's own config, so keep the previous copy beside it.
  await writeIfChanged(configPath, `${JSON.stringify(config, null, 2)}\n`, { ...options, backup: true });
}

async function resolveProfile(
  opts: { quiet?: boolean; host?: HostId | null } = {},
): Promise<{ profile: Profile; choseDefaults: boolean; chosenFields: HostDefaultField[] }> {
  // Seed from the stored defaults so flag-less runs keep them; a named host reads its own section first.
  const profile = await storedProfile(opts.host);

  // The chosen preset owns all three modes.
  let comboChosen = comboDefaultFlag !== undefined;
  if (tty() && !profileFlagsGiven && !applyUpdate) {
    const choice = await askInteractiveChoice(
      'Session-start defaults — Combo preset',
      [
        { value: 'off', label: 'off' },
        { value: 'lite', label: 'lite (recommended)', hint: 'caveman=lite, rtk=on, ponytail=lite' },
        { value: 'balanced', label: 'balanced', hint: 'caveman=full, rtk=on, ponytail=full' },
        { value: 'max', label: 'max', hint: 'caveman=ultra, rtk=on, ponytail=ultra' },
      ],
      profile.comboDefault,
    );
    if (choice.status === 'selected') {
      profile.comboDefault = choice.value;
      comboChosen = true;
    } else {
      closeRL();
      process.exit(130);
    }
  }

  // Explicit flags always win over the Combo preset; `inherit` hands those fields back to the shared store. SAFETY: a flag may set the literal 'inherit', which the stored type omits but the shared store accepts.
  const mutable = profile as unknown as Record<string, unknown>;
  if (comboDefaultFlag !== undefined) mutable.comboDefault = comboDefaultFlag;
  // A stored per-mode choice survives installs and updates; only a chosen preset rewrites it. pstack stays opt-in, so a preset never touches it.
  if (comboDefaultFlag === 'inherit') {
    Object.assign(mutable, { cavemanDefault: 'inherit', rtkDefault: 'inherit', ponytailDefault: 'inherit' });
  } else if (comboChosen) {
    const preset = COMBO_PRESET_MODES[profile.comboDefault] ?? COMBO_PRESET_MODES.off;
    profile.cavemanDefault = preset.caveman;
    profile.rtkDefault = preset.rtk;
    profile.ponytailDefault = preset.ponytail;
  }
  if (cavemanDefaultFlag !== undefined) mutable.cavemanDefault = cavemanDefaultFlag;
  if (rtkDefaultFlag !== undefined)
    mutable.rtkDefault = rtkDefaultFlag === 'on' ? true : rtkDefaultFlag === 'off' ? false : 'inherit';
  if (ponytailDefaultFlag !== undefined) mutable.ponytailDefault = ponytailDefaultFlag;
  if (pstackDefaultFlag !== undefined) profile.pstackDefault = pstackDefaultFlag;
  if (headroomDefaultFlag !== undefined) profile.headroomDefault = headroomDefaultFlag;
  if (codegraphDefaultFlag !== undefined) mutable.codegraphDefault = codegraphDefaultFlag;
  // The sync interval is shared by every agent, so it is written with the shared store on any install.
  if (codegraphSyncFlag !== undefined) profile.codegraphSync = codegraphSyncFlag as CodegraphSyncMode;

  const rtkLabel = mutable.rtkDefault === 'inherit' ? 'inherit' : profile.rtkDefault ? 'on' : 'off';
  if ((!opts.quiet && verbose) || dryRun)
    console.log(
      `  Defaults${opts.host ? ` for ${opts.host}` : ''}: combo=${profile.comboDefault} (caveman=${profile.cavemanDefault} · rtk=${rtkLabel} · ponytail=${profile.ponytailDefault} · pstack=${profile.pstackDefault} · headroom=${profile.headroomDefault}) · codegraph=${profile.codegraphDefault} · codegraph sync=${profile.codegraphSync}`,
    );
  // Only a run that actually chose (a preset pick or a per-mode flag) may write a host's own section, and only the fields it chose.
  const chosenFields: HostDefaultField[] = [];
  if (comboChosen) chosenFields.push('comboDefault', 'cavemanDefault', 'rtkDefault', 'ponytailDefault');
  if (cavemanDefaultFlag !== undefined && !chosenFields.includes('cavemanDefault')) chosenFields.push('cavemanDefault');
  if (rtkDefaultFlag !== undefined && !chosenFields.includes('rtkDefault')) chosenFields.push('rtkDefault');
  if (ponytailDefaultFlag !== undefined && !chosenFields.includes('ponytailDefault'))
    chosenFields.push('ponytailDefault');
  if (pstackDefaultFlag !== undefined) chosenFields.push('pstackDefault');
  if (headroomDefaultFlag !== undefined) chosenFields.push('headroomDefault');
  if (codegraphDefaultFlag !== undefined) chosenFields.push('codegraphDefault');
  return { profile, choseDefaults: comboChosen || profileFlagsGiven, chosenFields };
}

/** The optional Headroom prompt, asked once per interactive install after the combo preset; its enable rides the host section this install writes. */
async function maybeInstallHeadroom(profile: Profile, quiet: boolean, host: HostId): Promise<boolean> {
  // Every Tersio host has a model route Headroom can take, with or without its own writer.
  if (!headroomHostSupported(host)) return false;
  // A proxy that cannot fit is not offered: the measured floor is the reason, and it is printed.
  const machine = headroomFitsMachine();
  if (!machine.fits) {
    if (!quiet)
      sayTagged(`  [note] Headroom skipped — ${machine.detail}. Set TERSIO_HEADROOM_FORCE=1 to install it anyway`);
    return false;
  }
  if (!tty() || dryRun || applyUpdate || assumeYes) {
    // No prompt to answer, but a fresh install still gets one line about the optional mode.
    if (!quiet && !dryRun && !applyUpdate && profile.headroomDefault !== 'on') {
      sayTagged('  [note] Headroom is optional: enable it later with /headroom on, or from the dashboard');
    }
    return false;
  }
  if (resolveHeadroomBinary() !== null) {
    const answer = await askInteractiveConfirm(
      'Headroom is already installed — enable it for new sessions? (optional)',
    );
    if (answer.status !== 'confirmed' || !answer.value) return false;
    console.log('  🍃 Headroom — enabled');
    return true;
  }
  // The prompt names the tool that will actually run, so the optional step has no surprises. The hint is built from the same argv the executor uses — `python3 -m pip` on POSIX, `pip` on Windows.
  const uv = resolveHostBinary('uv');
  const via = uv ? 'uv' : 'pip';
  const cmd = uv ? 'uv' : IS_WINDOWS ? 'pip' : 'python3';
  const installArgs = uv
    ? ['tool', 'install', 'headroom-ai[all]']
    : IS_WINDOWS
      ? ['install', '--user', 'headroom-ai[all]']
      : ['-m', 'pip', 'install', '--user', 'headroom-ai[all]'];
  const installCommand = [cmd, ...installArgs].join(' ');
  const answer = await askInteractiveChoice(
    '🍃 Headroom — optional token-saver (compresses tool output and history)',
    [
      { value: 'install', label: `Install now (${via})`, hint: `runs: ${installCommand}` },
      { value: 'skip', label: 'Skip (optional)', hint: 'enable later with /headroom on or the dashboard' },
    ],
    'skip',
  );
  if (answer.status !== 'selected' || answer.value !== 'install') return false;
  console.log(`  🍃 Headroom — installing with ${via} (this can take a minute)…`);
  try {
    const shim = shimCommand(cmd, installArgs);
    await execP(shim.cmd, shim.args, { timeout: 300_000 });
  } catch {
    sayTagged('  [warn] Headroom install failed — set it up later: pip install "headroom-ai[all]"');
    return false;
  }
  if (resolveHeadroomBinary() === null) {
    sayTagged('  [warn] Headroom installed, but its command is not reachable yet — enable it once it is on PATH');
    return false;
  }
  console.log('  🍃 Headroom — installed and enabled');
  return true;
}

/**
 * The optional CodeGraph prompt, asked once per interactive install right after Headroom's. CodeGraph
 * is on by default, so Yes (the highlighted answer) changes nothing and No opts the target host out:
 * the answer rides the same host section the rest of the install writes.
 */
async function maybeAskCodegraph(profile: Profile, quiet: boolean, host: HostId): Promise<boolean> {
  if (!codegraphReachable(host)) return false;
  if (!tty() || dryRun || applyUpdate || assumeYes) return false;
  const installed = resolveCodeGraphLibrary() !== null;
  // Codex loads no CodeGraph extension; its prompt names the surfaces the flag actually reaches there.
  const question =
    host === 'codex'
      ? "🕸️ CodeGraph — rides the Tersio MCP tool, and Codex's hook keeps an existing index fresh. Enable it?"
      : installed
        ? '🕸️ CodeGraph — already installed. Keep it enabled for new sessions?'
        : '🕸️ CodeGraph — optional code intelligence (symbol index, callers, blast radius). Enable it?';
  const answer = await askInteractiveChoice(
    question,
    [
      {
        value: 'on',
        label: 'Yes (default)',
        hint: installed || host === 'codex' ? 'stays enabled' : 'the bundle downloads into ~/.tersio/codegraph',
      },
      { value: 'off', label: 'No (optional)', hint: 'enable later: tersio modes codegraph on' },
    ],
    'on',
  );
  if (answer.status !== 'selected' || answer.value !== 'off') return false;
  profile.codegraphDefault = 'off';
  if (!quiet) console.log('  CodeGraph — off for new sessions');
  return true;
}

/**
 * The MCP entry lives in the agent's own config file, not in this plugin tree, so the install asks
 * before writing it. A cancelled prompt stops the run, like every other prompt here.
 */
async function maybeInstallMcp(host: HostId, quiet: boolean): Promise<boolean> {
  if (hostCap(host)?.mcp === 'plugin') {
    if (!quiet && !dryRun && !applyUpdate) {
      sayTagged(`  [note] Tersio MCP rides inside the ${hostEntry(host).label} plugin — nothing to add here`);
    }
    return false;
  }
  if (!tersioMcpSupported(host)) {
    if (!quiet && !dryRun && !applyUpdate) {
      sayTagged('  [note] The Tersio MCP server rides inside the DeepSeek Harness bundle — nothing to add here');
    }
    return false;
  }
  if (dryRun) {
    if (!quiet) sayTagged(`  [dry-run] would add the Tersio MCP server for ${hostEntry(host).label}`);
    return false;
  }
  // An update refreshes what is there; it never opts a machine into the entry the install declined.
  if (applyUpdate) return tersioMcpConfigured(host);
  if (!tty() || assumeYes) return true;
  const answer = await askInteractiveConfirm(
    `Add the Tersio MCP server to ${hostEntry(host).label}? Gives the agent usage, modes and savings as tools (optional)`,
  );
  if (answer.status === 'cancelled') {
    closeRL();
    process.exit(130);
  }
  return answer.status === 'confirmed' && answer.value;
}

/** OMP's plugin manifest has no skills field, so the bundled skills join the user roots it does scan. */
async function stepOmpSkills(packageRoot: string, options: InstallOptions): Promise<void> {
  const skillsDir = path.join(packageRoot, 'skills');
  if (!existsSync(skillsDir)) return;
  const settingsPath = path.join(getOmpAgentDir(), 'settings.json');
  const before = parseJsonObject<Record<string, unknown>>(await readTextIfExists(settingsPath)) ?? {};
  const skills = { ...(before.skills as Record<string, unknown> | undefined) };
  const dirs = Array.isArray(skills.customDirectories) ? (skills.customDirectories as string[]).slice() : [];
  const at = dirs.findIndex((dir) => typeof dir === 'string' && dir.includes('tersio') && dir.endsWith('skills'));
  if (at >= 0 && dirs[at] === skillsDir) return;
  if (at >= 0) dirs[at] = skillsDir;
  else dirs.push(skillsDir);
  if (options.dryRun) {
    if (verbose && !options.quiet) sayTagged(`  [dry-run] would register ${skillsDir} as an OMP skill directory`);
    return;
  }
  await fs.mkdir(path.dirname(settingsPath), { recursive: true });
  await writeIfChanged(
    settingsPath,
    `${JSON.stringify({ ...before, skills: { ...skills, customDirectories: dirs } }, null, 2)}\n`,
    options,
  );
  if (!options.quiet) reportLine('config', `🛠️ /skill commands registered${verbose ? ` (${skillsDir})` : ''}`);
}

/** The Headroom half of a run: refresh the binary on --apply-update, then wire a supported host when the mode is on. */
async function lifecycleHeadroom(host: HostId, enabled: boolean, profile: Profile, quiet: boolean): Promise<void> {
  const bin = resolveHeadroomBinary();
  if (!bin) return;
  if (applyUpdate && !dryRun) {
    try {
      // `headroom update` asks before it upgrades; a piped stdin reads EOF and aborts, so `--yes` answers for it.
      await execP(bin, ['update', '--yes'], { timeout: 300_000, cwd: homeDir() });
      sayTagged('  Headroom — updated to the latest release');
    } catch (e) {
      // A partial update is not a success: the exit code tells a script what the summary line cannot.
      process.exitCode = 1;
      sayTagged(`  [warn] Headroom update failed: ${shortError(e)} — run: headroom update`);
    }
  }
  if (hostCap(host)?.headroomGateway) {
    if (!quiet && !dryRun && (enabled || profile.headroomDefault === 'on'))
      sayTagged(`  🍃 Headroom — ${hostEntry(host).label}: ${OMP_SESSION_HEADROOM_NOTE}`);
    return;
  }
  if (dryRun || !headroomHostSupported(host) || (!enabled && profile.headroomDefault !== 'on')) return;
  try {
    const proxyUrl = headroomProxyUrl();
    const preflight = headroomRoutePreflight(host);
    if (preflight && !preflight.ok) throw new Error(preflight.detail);
    // The config points the agent at the proxy, so the runtime starts first, forwarding what the route needs.
    const runtime = await ensureHeadroomRuntime(bin, headroomRouteUpstreams(host));
    if (!runtime.ok) throw new Error(runtime.detail);
    // One writer per agent, all of them Tersio's: the route is written and put back here.
    const routed = await routeHostOn(host, proxyUrl);
    if (!routed.ok) throw new Error(routed.detail);
    if (!quiet && verbose) sayTagged(`  🍃 Headroom — routed for ${hostEntry(host).label}`);
  } catch (e) {
    if (!quiet) sayTagged(`  🍃 Headroom — ${hostEntry(host).label} integration failed: ${(e as Error).message}`);
  }
}

let updatePromptDone = false;

// Bare `tersio` at a terminal picks a command; scripts and flags install.
async function runCommandMenu(): Promise<void> {
  printWelcome();
  // Interactive launches read the cached verdict; a six-hour-old cache refreshes here, so the prompt is occasional.
  const newer = await withInteractiveSpinner('Checking npm and GitHub for updates', () => checkForUpdate());
  const hasNewer = typeof newer === 'string' && newer !== 'unknown';
  if (hasNewer && !dryRun) {
    const answer = await askInteractiveConfirm(
      `tersio ${newer} is available (installed ${PACKAGE_VERSION}). Update the Tersio CLI now?`,
    );
    if (answer.status === 'confirmed' && answer.value) {
      await runLatestUpdate();
      closeRL();
      return;
    }
    if (answer.status === 'cancelled') {
      closeRL();
      process.exit(130);
    }
  }
  updatePromptDone = true;
  // The menu reads the check it just ran: a pending release names its version beside the update row, and the install row says up front that the optional Headroom step comes with it.
  const updateLabel = hasNewer ? `Update (${newer} available)` : 'Update';
  const updateHint = hasNewer
    ? `CLI ${PACKAGE_VERSION} → ${newer}; choose all agents or one`
    : 'choose all agents or one; the CLI refreshes with the update';
  const choice = await askInteractiveChoice(
    `Tersio — what next? (shared defaults; OMP: Codex session gateway; routes off; fallback bypass)\n${formatCliStatus(storedProfileSync())}`,
    [
      {
        value: 'install',
        label: 'Install plugin (Headroom optional)',
        hint: 'user scope + combo defaults; the Headroom install is offered next',
      },
      { value: 'update', label: updateLabel, hint: updateHint },
      { value: 'doctor', label: 'Doctor', hint: 'verify the installation' },
      { value: 'dashboard', label: 'Dashboard', hint: 'open the report in your browser' },
      { value: 'uninstall', label: 'Uninstall', hint: 'remove tersio and the add-ons you pick' },
    ],
    'install',
  );
  if (choice.status !== 'selected') {
    closeRL();
    process.exit(130);
  }
  switch (choice.value) {
    case 'install':
      await runInstall();
      break;
    case 'update': {
      const pinned = (() => {
        try {
          return parseHostArg(args) ?? null;
        } catch {
          return null;
        }
      })();
      if (pinned !== null) {
        await runLatestUpdate([pinned]);
        closeRL();
        break;
      }
      // Refresh the npm/GitHub verdict before the choice, so the outdated markers are current.
      const fresh = await withInteractiveSpinner('Checking npm and GitHub for updates', () => checkForUpdate(true));
      const latest = typeof fresh === 'string' && fresh !== 'unknown' ? fresh : PACKAGE_VERSION;
      const installed = detectHosts().filter((host) => host.installed);
      const outdated = installed.filter((host) => host.version !== null && newerThan(latest, host.version));
      const targets: Array<{ value: string; label: string; hint?: string }> = [
        ...(installed.length > 0
          ? [
              {
                value: 'agents',
                label: 'AI agents',
                hint: `${installed.map((host) => host.label).join(', ')} — pick one next`,
              },
            ]
          : []),
        { value: 'cli', label: 'Tersio CLI only', hint: 'leave agent extensions as they are' },
      ];
      const pick = await askInteractiveChoice('Update what?', targets, targets[0].value);
      if (pick.status !== 'selected') {
        closeRL();
        process.exit(130);
      }
      let hosts: string[] = [];
      if (pick.value === 'agents') {
        const agents = [
          {
            value: 'all',
            label: `All installed agents${outdated.length > 0 ? ` (${outdated.length} outdated)` : ''}`,
            hint: `Tersio CLI + ${installed.length} agent${installed.length === 1 ? '' : 's'}`,
          },
          ...installed.map((host) => ({
            value: host.id,
            label: `${host.label}${host.version !== null && newerThan(latest, host.version) ? ` (${host.version} outdated)` : ''}`,
            hint: host.version ? `installed ${host.version}` : 'installed',
          })),
        ];
        const agentPick = await askInteractiveChoice('Which AI agents?', agents, 'all');
        if (agentPick.status !== 'selected') {
          closeRL();
          process.exit(130);
        }
        hosts = agentPick.value === 'all' ? installed.map((host) => host.id) : [agentPick.value];
      }
      await runLatestUpdate(hosts);
      closeRL();
      break;
    }
    case 'doctor': {
      const summary = await runDoctor();
      if (!dryRun && summary.missing + summary.warn > 0) {
        const fixIt = await askInteractiveConfirm('Doctor found problems — repair them now?');
        if (fixIt.status === 'confirmed' && fixIt.value) {
          const { runDoctorRepairs } = await import('./doctor-fix.ts');
          const failed = await runDoctorRepairs(['all']);
          if (failed.length === 0) {
            console.log('\n  Repairs done — rechecking.');
            await runDoctor();
          } else {
            console.log(`\n  ${failed.length} repair(s) failed (${failed.join(', ')}) — see [fail] lines above.`);
          }
        }
      }
      closeRL();
      break;
    }
    case 'dashboard':
      await runDashboard({ port: dashboardPort, open: true, exportFile: dashboardExport, currency });
      closeRL();
      break;
    case 'uninstall':
      await runUninstall();
      closeRL();
      break;
  }
}

// Which host this run targets. --host pins it; scripts and --yes keep the default of Oh My Pi.
let targetHost: HostId = 'omp';

async function chooseHost(title: string, only?: HostId[]): Promise<HostId> {
  const hosts = detectHosts().filter((host) => !only || only.includes(host.id));
  const options: Array<{ value: string; label: string; hint?: string; disabled?: boolean }> = hostOptions(hosts);
  const choice = await askInteractiveChoice(title, options, targetHost);
  if (choice.status !== 'selected') {
    closeRL();
    process.exit(130);
  }
  return choice.value as HostId;
}

function hostEntry(id: HostId): HostEntry {
  return detectHosts().find((host) => host.id === id) as HostEntry;
}

/** pi discovers a subdirectory only through an index file or a package.json with `pi.extensions`, so rtk/ needs one or both files stay dead. */
async function stepPiRtkManifest(extDir: string, options: WriteOptions): Promise<void> {
  await syncTreeFiles(extDir, [PI_RTK_MANIFEST], options);
}

// pi auto-discovers `<agent-dir>/extensions/**/index.ts`, so this route writes the same tree and registers nothing.
async function stepPiLayer(options: InstallOptions): Promise<void> {
  const agentDir = piAgentDir();
  const extDir = path.join(agentDir, 'extensions');
  const declared = piTersioSource(agentDir);
  if (declared)
    sayTagged(
      `  [note] pi also has a tersio package (${declared}) — remove one, or both copies load: pi remove npm:${PACKAGE_NAME}`,
    );

  if (!options.quiet) console.log(`  Pi — write the extension tree (${extDir})`);
  await stepSharedSessionState(extDir, options);
  // OMP loads rtk/session.ts from its plugin manifest, so only the pi tree copies it.
  await copySources(extDir, filesUnder('rtk'), 'rtk/session.ts', options);
  await stepRtkFilter(extDir, options);
  await stepPiRtkManifest(extDir, options);
  await stepTiming(extDir, options);
  await stepCaveman(extDir, options);
  await stepCombo(extDir, options);
  await stepPstack(extDir, options);
  await stepHeadroom(extDir, options);
  await stepCodegraph(extDir, options);
  await stepTrim2(extDir, options);
  await stepTersioCommands(extDir, options);
  await stepPonytailForPi(agentDir, options, 'pi');
  await reapObsoleteTreeDirs(extDir, options);
}

async function stepPigLayer(options: InstallOptions): Promise<void> {
  const agentDir = pigAgentDir();
  const extDir = path.join(agentDir, 'extensions');
  const declared = pigTersioSource(agentDir);
  if (declared)
    sayTagged(
      `  [note] pig also has a tersio package (${declared}) — remove one, or both copies load: pig remove npm:${PACKAGE_NAME}`,
    );

  if (!options.quiet) console.log(`  PiG — write the extension tree (${extDir})`);
  await stepSharedSessionState(extDir, options);
  await copySources(extDir, filesUnder('rtk'), 'rtk/session.ts', options);
  await stepRtkFilter(extDir, options);
  await stepPiRtkManifest(extDir, options);
  await stepTiming(extDir, options);
  await stepCaveman(extDir, options);
  await stepCombo(extDir, options);
  await stepPstack(extDir, options);
  await stepHeadroom(extDir, options);
  await stepCodegraph(extDir, options);
  await stepTrim2(extDir, options);
  await stepTersioCommands(extDir, options);
  await stepPonytailForPi(agentDir, options, 'pig');
  await reapObsoleteTreeDirs(extDir, options);
}

// A local dir, not an npm spec: pi only version-checks npm entries, so this avoids the update nag.
const PI_PONYTAIL_PACKAGE = `${JSON.stringify({ name: 'ponytail', version: '0.0.0', private: true, pi: { extensions: ['./pi-extension/index.ts'], skills: ['./skills'] } }, null, 2)}\n`;

async function stepPonytailForPi(agentDir: string, options: InstallOptions, host: 'pi' | 'pig' = 'pi'): Promise<void> {
  if (!options.quiet) reportLine('modes', `🧠 Ponytail — local ${host} package`);
  const root = PONYTAIL_DIR;
  const dest = path.join(agentDir, 'ponytail');
  if (!root) {
    console.log('  [skip] Ponytail package not found next to the CLI');
    console.log(`  [hint] The /ponytail command will not work; run: tersio update --host ${host}`);
    return;
  }
  await writeIfChanged(path.join(dest, 'package.json'), PI_PONYTAIL_PACKAGE, options);
  for (const rel of PI_PONYTAIL_FILES) {
    let text: string;
    try {
      text = await fs.readFile(path.join(root, ...rel.split('/')), 'utf8');
    } catch {
      sayTagged(`  [fail] Ponytail file missing: ${rel}`);
      return;
    }
    await writeIfChanged(path.join(dest, ...rel.split('/')), text, options);
  }
  if (options.dryRun) return;
  // Only when pi still declares the npm spec: with nothing to remove, remove still warns and exits non-zero.
  const declared = await piDeclaredPackages(agentDir);
  if (declared.some(isNpmPonytailPackage)) {
    try {
      await execNetwork(`Removing the ${host} npm copy of Ponytail`, host, ['remove', 'npm:@dietrichgebert/ponytail'], {
        timeout: 120000,
      });
    } catch (e) {
      sayTagged(`  [warn] ${host} remove ponytail: ${shortError(e)}`);
    }
  }
  await registerPiLocalPonytail(agentDir, dest, options);
}

// pi declares its package sources in settings.json; [] when the file is absent or unreadable.
async function piDeclaredPackages(agentDir: string): Promise<unknown[]> {
  try {
    const settings = JSON.parse(await fs.readFile(path.join(agentDir, 'settings.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    return Array.isArray(settings.packages) ? settings.packages : [];
  } catch {
    return [];
  }
}

const isNpmPonytailPackage = (value: unknown): boolean =>
  typeof value === 'string' && value.startsWith('npm:@dietrichgebert/ponytail');

// pi lists package sources in settings; swap the npm spec for the local dir.
async function registerPiLocalPonytail(agentDir: string, dest: string, options: InstallOptions): Promise<void> {
  const settingsPath = path.join(agentDir, 'settings.json');
  let settings: Record<string, unknown>;
  try {
    settings = JSON.parse(await fs.readFile(settingsPath, 'utf8')) as Record<string, unknown>;
  } catch {
    return;
  }
  const packages = (Array.isArray(settings.packages) ? settings.packages : []) as unknown[];
  const kept = packages.filter((p) => !isNpmPonytailPackage(p));
  if (!kept.includes(dest)) kept.push(dest);
  settings.packages = kept;
  await fs.writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  if (!options.quiet) sayTagged(`  [write] pi package source → ${dest}`);
}

// Name the preset this run actually chose, instead of a hardcoded level.
function comboHint(host: string, comboDefault: string): string {
  return comboDefault === 'off'
    ? `\nDone — restart ${host}.`
    : `\nDone — restart ${host}, then /combo ${comboDefault}.`;
}

/** DeepSeek Harness mounts the tersio package itself as a bundle: one add per profile, and reconcile keeps each layer mounted. */
async function stepDsh(installOptions: InstallOptions): Promise<void> {
  const root = findPackageRoot(EXT_DIR);
  // A checkout mounts link:<root>; the registry copy carries the dsh field only from the release that ships it.
  const fromCheckout = existsSync(path.join(root, 'tersio.ts'));
  const spec = fromCheckout ? `link:${root}` : `npm:${PACKAGE_NAME}@${PACKAGE_VERSION}`;
  const profiles = dshCliProfiles();
  // The bundle carries the same modes the other hosts install one by one, so the report names them here.
  if (!installOptions.quiet && !installOptions.dryRun) {
    reportLine('modes', '🪨 Caveman — session mode and rule bodies');
    reportLine('modes', '🧠 Ponytail — bundled in this plugin');
    reportLine('modes', '🧩 Combo — preset switch');
    reportLine('optional', '🥔 pstack — the rigor mode');
    reportLine('optional', '🍃 Headroom — the token-saver mode');
    reportLine('optional', '🕸️ CodeGraph — knowledge graph extension');
  }
  if (installOptions.dryRun) {
    console.log(
      `  [dry-run] would run: dsh plugin --profile <${profiles.join(',') || 'none'}> add ${spec} for every CLI profile`,
    );
  } else {
    for (const profile of profiles) {
      const mount = [...dshRunner(), 'plugin', '--profile', profile, 'add', spec];
      await execP(mount[0], mount.slice(1), { timeout: 300_000, cwd: homeDir() });
      if (!dshProfileBundles(profile).includes(PACKAGE_NAME)) {
        throw new Error(
          `the dsh ${profile} profile did not mount the tersio bundle — the installed release must ship the dsh bundle field`,
        );
      }
      if (!installOptions.quiet) reportLine('config', `🐋 DeepSeek Harness — bundle mounted in the ${profile} profile`);
      // A GUI launch inherits no shell PATH, so the MCP row gets the binary that exists, not the name.
      const binary = resolveHostBinary('tersio');
      if (binary && writeDshMcpCommand(profile, binary) && !installOptions.quiet) {
        if (verbose) reportLine('config', `🐋 DeepSeek Harness — MCP command pinned to ${binary}`);
      }
    }
  }
  // The Electron app owns its desktop profile and refuses CLI writes; its Plugins pane is the install path.
  if (dshDesktopProfilePresent() && !installOptions.quiet) {
    reportLine(
      'config',
      `🐋 DeepSeek Harness (desktop app) — add ${PACKAGE_NAME} from Plugins → Add plugin, then restart the app`,
    );
  }
}

/**
 * Codex installs from a generated local marketplace with absolute command paths. Removing first
 * makes an upgrade replace the cached files instead of reporting an already-installed plugin.
 */
async function stepCodex(options: InstallOptions): Promise<void> {
  const codex = resolveCodexBinary();
  if (!codex) throw new Error('codex not found — install Codex CLI or the ChatGPT desktop app first');
  if (!existsSync(codexPackagedPluginDir()))
    throw new Error(`packaged Codex plugin missing: ${codexPackagedPluginDir()}`);
  const root = codexLocalMarketplaceRoot();

  const removePlugin = ['plugin', 'remove', CODEX_PLUGIN_ID, '--json'];
  const removeMarketplace = ['plugin', 'marketplace', 'remove', CODEX_MARKETPLACE_NAME, '--json'];
  const addMarketplace = ['plugin', 'marketplace', 'add', root, '--json'];
  const addPlugin = ['plugin', 'add', CODEX_PLUGIN_ID, '--json'];
  if (options.dryRun) {
    if (!options.quiet) {
      sayTagged(`  [dry-run] would materialize ${codexLocalMarketplaceRoot()}`);
      sayTagged(`  [dry-run] would write Codex prompts to ${codexPromptsDir()}`);
      sayTagged(`  [dry-run] would run: codex ${removePlugin.join(' ')}`);
      sayTagged(`  [dry-run] would run: codex ${removeMarketplace.join(' ')}`);
      sayTagged(`  [dry-run] would run: codex ${addMarketplace.join(' ')}`);
      sayTagged(`  [dry-run] would run: codex ${addPlugin.join(' ')}`);
    }
    return;
  }

  if (!options.quiet) reportLine('config', `🤖 Codex — local marketplace registered${verbose ? ` (${root})` : ''}`);
  await fs.mkdir(codexHome(), { recursive: true });
  for (const [rel, text] of Object.entries(codexLocalPluginFiles())) {
    await writeIfChanged(path.join(root, ...rel.split('/')), text, options);
  }
  await fs.mkdir(codexPromptsDir(), { recursive: true });
  for (const [name, text] of Object.entries(codexPromptFiles())) {
    await writeIfChanged(path.join(codexPromptsDir(), `${name}.md`), text, options);
  }
  // Both removals are idempotent only in Tersio's intent, not in the CLI's exit code, so a miss is fine.
  if (codexPluginInstalled() || installedCodexPlugin().complete) {
    await execP(codex, removePlugin, { timeout: 120_000, cwd: homeDir() }).catch(() => undefined);
  }
  await execP(codex, removeMarketplace, { timeout: 120_000, cwd: homeDir() }).catch(() => undefined);
  await execP(codex, addMarketplace, { timeout: 120_000, cwd: homeDir() });
  await execP(codex, addPlugin, { timeout: 120_000, cwd: homeDir() });

  const state = installedCodexPlugin();
  if (!state.complete || !state.enabled) {
    throw new Error(
      `Codex did not enable ${CODEX_PLUGIN_ID}${state.missing.length ? ` (missing: ${state.missing.join(', ')})` : ''}`,
    );
  }
  // Current Codex removed plugin-declared hooks, so the copy inside the plugin never runs. The
  // user-level file is the only surface that does, and it is the one rtk and headroom also use.
  const installed = ensureCodexUserHook(codexHookCommand(), codexUserHooksFile(), Boolean(options.dryRun));
  if (!options.quiet) {
    reportLine('config', `🤖 Codex — plugin ${state.version ?? 'installed'} enabled`);
    if (!installed.ok) {
      sayTagged(`  [warn] could not write ${codexUserHooksFile()}: ${installed.detail}`);
    } else if (options.dryRun) {
      sayTagged(`  [dry-run] would add the Tersio prompt hook to ${codexUserHooksFile()}`);
    } else {
      reportLine('config', '🤖 Codex — prompt hook registered (approve it once in /hooks)');
    }
  }
}
/**
 * Claude Code installs from a local marketplace with relative plugin sources. Removing first makes an
 * upgrade replace the cached copy instead of reporting an already-installed plugin.
 */
async function stepClaude(options: InstallOptions): Promise<void> {
  const claude = resolveHostBinary('claude');
  if (!claude) throw new Error('claude not found — install Claude Code first');
  const root = claudeLocalMarketplaceRoot();

  const removePlugin = ['plugin', 'uninstall', CLAUDE_PLUGIN_ID, '--scope', 'user'];
  const removeMarketplace = ['plugin', 'marketplace', 'remove', CLAUDE_MARKETPLACE_NAME];
  const addMarketplace = ['plugin', 'marketplace', 'add', root];
  const addPlugin = ['plugin', 'install', CLAUDE_PLUGIN_ID, '--scope', 'user'];
  if (options.dryRun) {
    if (!options.quiet) {
      sayTagged(`  [dry-run] would materialize ${root}`);
      sayTagged(`  [dry-run] would run: claude ${removePlugin.join(' ')}`);
      sayTagged(`  [dry-run] would run: claude ${removeMarketplace.join(' ')}`);
      sayTagged(`  [dry-run] would run: claude ${addMarketplace.join(' ')}`);
      sayTagged(`  [dry-run] would run: claude ${addPlugin.join(' ')}`);
    }
    return;
  }

  if (!options.quiet)
    reportLine('config', `🤖 Claude Code — local marketplace registered${verbose ? ` (${root})` : ''}`);
  for (const [rel, text] of Object.entries(claudeLocalPluginFiles())) {
    await writeIfChanged(path.join(root, ...rel.split('/')), text, options);
  }
  // Both removals are idempotent only in Tersio's intent, not in the CLI's exit code, so a miss is fine.
  await execP(claude, removePlugin, { timeout: 120_000, cwd: homeDir() }).catch(() => undefined);
  await execP(claude, removeMarketplace, { timeout: 120_000, cwd: homeDir() }).catch(() => undefined);
  await execP(claude, addMarketplace, { timeout: 120_000, cwd: homeDir() });
  await execP(claude, addPlugin, { timeout: 120_000, cwd: homeDir() });

  const state = installedClaudePlugin();
  if (!state.complete || !state.enabled) {
    const why = state.missing.length ? ` (missing: ${state.missing.join(', ')})` : state.enabled ? '' : ' (disabled)';
    throw new Error(`Claude Code did not install ${CLAUDE_PLUGIN_ID}${why}`);
  }
  if (!options.quiet) reportLine('config', `🤖 Claude Code — plugin ${state.version ?? 'installed'} enabled`);
  await stepRtk(options, 'claude');
  // rtk init always writes the hook; the stored Claude preference decides whether it stays.
  setClaudeRtkHook(readRtkDefault('claude'));
  if (!options.quiet)
    reportLine('config', '🤖 Claude Code — the combo strip draws above the prompt, and /tersio prints it');
}

/** Link the bundled upstream CLI into ~/.local/bin and say what happened, once the bundle is in place. */
async function linkCodeGraphCliSummary(quiet: boolean): Promise<void> {
  const link = await linkCodeGraphCli();
  if (quiet || link !== 'linked') return;
  const dir = path.join(homeDir(), '.local', 'bin');
  console.log(
    `  🕸️ CodeGraph CLI linked${verbose ? ` at ${dir}/codegraph` : ''} (the full upstream CLI: codegraph --help)`,
  );
  if (!(process.env.PATH ?? '').split(path.delimiter).includes(dir)) {
    sayTagged(`  [note] ${dir} is not on PATH yet — add it to use the bare codegraph command`);
  }
}

async function runInstall(forcedHost?: HostId): Promise<void> {
  let hostChosen = false;

  // Ask the host first: it decides the tree, the cleanup, and the defaults file.
  let pinned: HostId | undefined;
  try {
    pinned = parseHostArg(args);
  } catch (e) {
    console.error(`[fail] ${(e as Error).message}`);
    process.exit(1);
  }
  const ompHeadroomRequest =
    (forcedHost ?? pinned) === 'omp' && (headroomDefaultFlag === 'on' || headroomDefaultFlag === 'inherit');
  if (command === null && tty() && !yes && !updatePromptDone && !ompHeadroomRequest) {
    await runCommandMenu();
    return;
  }

  if (forcedHost) targetHost = forcedHost;
  else if (pinned) targetHost = pinned;
  else if (tty() && !yes && !dryRun && !applyUpdate && command !== 'uninstall') {
    targetHost = await chooseHost('Install Tersio into which agent?');
    hostChosen = true;
  }
  // A default the run actually chose (flag, pinned host, or an interactive pick) belongs to that agent; a bare reinstall keeps the shared store.
  const hostExplicit = forcedHost !== undefined || pinned !== undefined || hostChosen;
  // A gateway host has no durable route to write, so its preflight refusal must not block the saved default.
  const headroomRefusal = hostCap(targetHost)?.headroomGateway ? null : headroomRoutePreflight(targetHost);
  if (
    headroomRefusal &&
    !headroomRefusal.ok &&
    (headroomDefaultFlag === 'on' ||
      (hostExplicit && headroomDefaultFlag === 'inherit' && storedProfileSync().headroomDefault === 'on'))
  ) {
    console.error(`[fail] Cannot enable Headroom: ${headroomRefusal.detail}`);
    process.exitCode = 1;
    closeRL();
    return;
  }
  if (targetHost === 'omp') {
    getOmpAgentDir();
    getOmpPluginsDir();
  }

  // apply-update stays silent: the parent printed the plan.
  const quiet = applyUpdate;
  // The whole install reports in bands, whatever the agent: one shape for every run.
  collected = [];
  if (!quiet) printWelcome();

  if (dryRun && !quiet) console.log('Preview — no changes will be written.\n');

  if (!quiet) {
    console.log(`Installing Tersio v${PACKAGE_VERSION}`);
  }

  // Nudge about a newer release; silent without a TTY.
  if (tty() && !applyUpdate && command !== 'uninstall') {
    const newer = await checkForUpdate();
    if (typeof newer === 'string' && newer !== 'unknown') {
      // Update pending: offer it here; yes runs the full update and stops.
      if (command === null && !dryRun && !yes && !updatePromptDone) {
        const answer = await askInteractiveConfirm(
          `tersio ${newer} is available (installed ${PACKAGE_VERSION}). Update the Tersio CLI now?`,
        );
        if (answer.status === 'confirmed' && answer.value) {
          await runLatestUpdate();
          closeRL();
          return;
        }
        if (answer.status === 'cancelled') {
          closeRL();
          process.exit(130);
        }
        console.log(`\n  [update] staying on ${PACKAGE_VERSION} — run \`tersio update\` anytime`);
      } else {
        console.log(`\n  [update] tersio ${newer} available (installed ${PACKAGE_VERSION}) — run \`tersio update\``);
      }
    }
  }

  // Resolve session defaults: flags > interactive prompt > defaults; a named host reads its own section first.
  const { profile, choseDefaults, chosenFields } = await resolveProfile({
    quiet,
    host: hostExplicit ? targetHost : null,
  });
  // The optional Headroom prompt comes right after the combo preset. With a chosen host the enable rides that agent's own section; a bare install has no section to ride, so the shared default carries it.
  if (headroomRefusal && !headroomRefusal.ok && tty() && !quiet)
    sayTagged(`  [note] Headroom — ${headroomRefusal.detail}`);
  const headroomEnabled =
    headroomRefusal && !headroomRefusal.ok ? false : await maybeInstallHeadroom(profile, quiet, targetHost);
  if (headroomEnabled) {
    if (hostExplicit && !chosenFields.includes('headroomDefault')) chosenFields.push('headroomDefault');
    if (!hostExplicit) profile.headroomDefault = 'on';
  } else if (hostExplicit && !headroomHostSupported(targetHost)) {
    // No route means no endpoint change, so the host's own section starts off.
    profile.headroomDefault = 'off';
    if (!chosenFields.includes('headroomDefault')) chosenFields.push('headroomDefault');
  }
  await lifecycleHeadroom(targetHost, headroomEnabled, profile, quiet);
  // The optional CodeGraph prompt rides the same slot: Yes keeps the default, No opts the target out.
  const codegraphChosen = await maybeAskCodegraph(profile, quiet, targetHost);
  if (codegraphChosen && !chosenFields.includes('codegraphDefault')) chosenFields.push('codegraphDefault');
  // Asked here, written with the other config below, so the question lands before the final confirm.
  const mcpWanted = await maybeInstallMcp(targetHost, quiet);

  // apply-update refreshes every add-on like a reinstall.
  const installOptions: InstallOptions = { dryRun, verbose, yes, reinstall: applyUpdate, quiet };

  // Point of no return: disk writes start here; pipes stay unattended.
  if (!yes && !dryRun && !applyUpdate && tty()) {
    const target = hostEntry(targetHost);
    // Paths stay under --verbose: a plain run says which agent, not where its files land.
    if (verbose) {
      const where =
        targetHost === 'pi'
          ? path.join(piAgentDir(), 'extensions')
          : targetHost === 'pig'
            ? path.join(pigAgentDir(), 'extensions')
            : targetHost === 'opencode'
              ? path.join(HOME, '.config', 'opencode', 'plugins', 'tersio')
              : targetHost === 'dsh'
                ? path.join(dshHome(), 'profiles', 'web')
                : targetHost === 'codex'
                  ? path.join(codexLocalMarketplaceRoot(), 'plugins', 'tersio')
                  : targetHost === 'claude'
                    ? claudeLocalMarketplaceRoot()
                    : path.join(getOmpAgentDir(), 'extensions');
      console.log(`  target → ${where}`);
    }
    console.log(`\nWill install into ${target.label}:`);
    console.log(
      targetHost === 'codex'
        ? '  caveman · ponytail · pstack session modes'
        : '  caveman · rtk · ponytail session modes',
    );
    console.log(`  session defaults${verbose ? ` → ${tersioSettingsFile()}` : ''}`);
    const go = await askInteractiveConfirm(`Are you sure you want to install Tersio into ${target.label}?`);
    if (go.status !== 'confirmed' || !go.value) {
      closeRL();
      console.log('\nAborted. Nothing was changed.');
      return;
    }
  }

  if (targetHost !== 'codex') {
    try {
      const v = (await execP(OMP_BIN, ['--version'])).stdout.trim();
      if (verbose && !quiet) console.log(`  omp ${v}`);
    } catch {
      if (targetHost === 'omp') console.log("  [fail] omp not found — ensure it's installed");
    }
  }
  if (targetHost === 'pig') {
    try {
      const v = (await execP('pig', ['--version'])).stdout.trim();
      if (verbose && !quiet) console.log(`  pig ${v}`);
    } catch {
      console.log("  [fail] pig not found — ensure it's installed");
    }
  }
  // One MCP server for every host: retrieval, modes, and stats share `tersio mcp`.
  const mcpReady = mcpWanted && ensureTersioMcp(targetHost);
  if (mcpWanted && !mcpReady && !quiet) {
    sayTagged(`  [warn] could not configure the Tersio MCP entry for ${hostEntry(targetHost).label}`);
  }
  if (targetHost === 'dsh') {
    const [bin, ...rest] = dshRunner();
    try {
      const v = (await execP(bin, [...rest, '--version'], { cwd: homeDir() })).stdout.trim();
      if (verbose && !quiet) console.log(`  dsh ${v}`);
    } catch {
      console.log('  [warn] dsh --version did not answer — the bundle add still tries');
    }
  }

  const failures: string[] = [];
  const capture = async (label: string, work: () => Promise<void>): Promise<void> => {
    try {
      await work();
    } catch (e) {
      failures.push(label);
      // The summary says "failure(s)", so a scripted run reads the same verdict from the exit code.
      process.exitCode = 1;
      sayTagged(`  [fail] ${label}: ${shortError(e)}`);
    }
  };
  const writeHostSettings = async (headroomOn: boolean, saveDefaults = true): Promise<void> => {
    // The report owns the output while it collects, so the store's line is a Configuration member.
    await writePluginSettings(profile, installOptions, {
      keepSharedModes: hostExplicit,
      report: (line) => reportLine('config', line),
    });
    if (saveDefaults && hostExplicit && (choseDefaults || headroomEnabled || codegraphChosen)) {
      await saveHostDefaults(
        targetHost,
        chosenFields,
        headroomOn ? { ...profile, headroomDefault: 'on' } : profile,
        installOptions,
      );
    }
  };
  const finishHost = (hint: string): void => {
    if (!quiet) flushReport();
    if (failures.length > 0) console.log(`\nDone with ${failures.length} failure(s) — see [fail] lines above.`);
    else console.log(hint);
    closeRL();
  };
  // The bundle is optional: a failed download leaves the extension installed and the session
  // bootstraps it later, so it warns instead of failing a run the rest of which succeeded.
  // Every host that can reach CodeGraph keeps its telemetry off, whether it loads the extension or the MCP tool.
  if (codegraphReachable(targetHost) && profile.codegraphDefault === 'on') {
    // Only an extension host downloads at install: the MCP-only hosts bootstrap the bundle on first use.
    if (supportsCodegraph(targetHost)) {
      if (!resolveCodeGraphLibrary()) {
        if (dryRun) {
          if (!quiet) sayTagged('  [dry-run] would install the CodeGraph runtime');
        } else if (process.env.PI_OFFLINE === '1') {
          if (!quiet) sayTagged('  [warn] CodeGraph runtime is unavailable while offline.');
        } else {
          try {
            const version = await installCodeGraphBundle();
            if (!quiet) reportLine('optional', `🕸️ CodeGraph runtime ${version} installed`);
          } catch (error) {
            // shortError keeps the whole stderr; a warning line names the first one and stops.
            const reason = shortError(error).split('\n')[0] ?? '';
            sayTagged(`  [warn] CodeGraph runtime not installed (${reason}); a session will retry it.`);
          }
        }
      }
      await linkCodeGraphCliSummary(quiet);
    }
    // Telemetry stays off on every host, MCP-only ones included.
    await disableCodeGraphTelemetry();
  }

  if (targetHost === 'codex') {
    await capture('codex plugin', () => stepCodex(installOptions));
    await capture('settings', () => writeHostSettings(false));
    finishHost('\nDone. Restart Codex and review the Tersio hooks in /hooks.');
    return;
  }

  if (targetHost === 'claude') {
    await capture('claude plugin', () => stepClaude(installOptions));
    await capture('settings', () => writeHostSettings(false));
    finishHost('\nDone. Start Claude Code and the combo strip draws above the prompt.');
    return;
  }

  if (targetHost === 'opencode') {
    await capture('opencode tree', () => stepOpencode(installOptions));
    await capture('rtk', () => stepRtk(installOptions, 'opencode'));
    await capture('headroom', () => lifecycleHeadroom(targetHost, headroomEnabled, profile, quiet));
    await capture('settings', () => writeHostSettings(headroomEnabled));
    finishHost(comboHint('OpenCode', profile.comboDefault));
    return;
  }

  if (targetHost === 'dsh') {
    if (!dshPresent()) {
      console.log(
        '  [fail] DeepSeek Harness not found — install its CLI (dsh), the desktop app, or use npx @deepseek-ai/dsh',
      );
      closeRL();
      return;
    }
    await capture('dsh bundle', () => stepDsh(installOptions));
    await capture('settings', () => writeHostSettings(false));
    finishHost('\nDone. Restart dsh web to load the tersio bundle.');
    return;
  }

  if (targetHost === 'pi') {
    await capture('pi tree', () => stepPiLayer(installOptions));
    await capture('rtk', () => stepRtk(installOptions, 'pi'));
    await capture('settings', () => writeHostSettings(headroomEnabled));
    finishHost(comboHint('pi', profile.comboDefault));
    return;
  }

  if (targetHost === 'pig') {
    await capture('pig tree', () => stepPigLayer(installOptions));
    await capture('rtk', () => stepRtk(installOptions, 'pig'));
    await capture('settings', () => writeHostSettings(headroomEnabled, false));
    finishHost(comboHint('PiG', profile.comboDefault));
    return;
  }
  const userExtDir = path.join(getOmpAgentDir(), 'extensions');

  let selfPlugin = false;
  await capture('self-plugin', async () => {
    selfPlugin = await stepSelfPlugin(getOmpPluginsDir(), installOptions);
  });
  if (selfPlugin && mcpReady && !repointTersioMcp(targetHost) && !quiet) {
    sayTagged(`  [warn] could not configure the Tersio MCP entry for ${hostEntry(targetHost).label}`);
  }
  await capture('ponytail', () => stepPonytail(getOmpPluginsDir(), installOptions));
  await capture('rtk', () => stepRtk(installOptions));

  // The plugin manifest owns every mode extension; only a failed registration falls back to the agent tree.
  const pluginExtDir = path.join(getOmpPluginsDir(), 'node_modules', '@krtclcdy', 'tersio', 'extensions');
  const ownsTree = selfPlugin || dryRun;
  const extDir = ownsTree ? pluginExtDir : userExtDir;
  // A failed registration is the one case worth a line: the tree it fell back to is not the normal path.
  if (!quiet && !ownsTree) console.log('  [note] plugin registration failed — add-ons load from the agent tree');

  await capture('shared', () => stepSharedSessionState(extDir, installOptions));
  await capture('rtk session', () => stepRtkSession(extDir, installOptions));
  await capture('rtk filter', () => stepRtkFilter(extDir, installOptions));
  await capture('timing', () => stepTiming(extDir, installOptions));
  await capture('caveman', () => stepCaveman(extDir, installOptions));
  await capture('combo', () => stepCombo(extDir, installOptions));
  await capture('pstack', () => stepPstack(extDir, installOptions));
  await capture('headroom', () => stepHeadroom(extDir, installOptions));
  await capture('codegraph', () => stepCodegraph(extDir, installOptions));
  await capture('trim2', () => stepTrim2(extDir, installOptions));
  await capture('commands', () => stepTersioCommands(extDir, installOptions));
  await capture('skills', () => stepOmpSkills(path.dirname(pluginExtDir), installOptions));
  if (ownsTree) await capture('plugin entry', () => stepPluginEntry(extDir, installOptions));
  if (ownsTree) await capture('plugin manifest', () => syncPluginManifest(path.dirname(pluginExtDir), installOptions));
  if (ownsTree) await capture('retired agent copies', () => stepRetireAgentCopies(userExtDir, installOptions));
  // Retired FILE names, not dirs: the plugin tree ships a live `shared/`, so only the obsolete list may sweep it.
  if (ownsTree)
    await capture('retired tree files', async () => {
      await reapObsoleteTreeDirs(extDir, installOptions);
    });
  // Settings is a Configuration step, so it writes before the report flushes and its line stays in that band.
  if (selfPlugin) await capture('settings', () => writeHostSettings(headroomEnabled));
  // The omp path returns through here, not finishHost, so it flushes the same report on its own.
  if (!quiet) flushReport();

  if (quiet) {
    if (failures.length > 0)
      console.log(`  add-ons: ${failures.length} failed (${failures.join(', ')}) — see [fail] lines above`);
  } else {
    console.log(
      failures.length === 0
        ? comboHint('OMP', profile.comboDefault)
        : `\nDone with ${failures.length} failure(s) — see [fail] lines above.`,
    );
  }

  closeRL();
}
export { runInstall };
