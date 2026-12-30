// cli/update.ts — update check, per-add-on plan, latest-installer run.
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  args,
  BUN_BIN,
  dryRun,
  execP,
  HOME,
  IS_WINDOWS,
  NPM_BIN,
  PACKAGE_BIN,
  PACKAGE_NAME,
  PACKAGE_VERSION,
  parseJsonObject,
  verbose,
} from './common.ts';
import { execNetwork, sayTagged } from './interactive.ts';
import {
  CAVEMAN_BODY_PATHS,
  CAVEMAN_RAW,
  cavemanRelease,
  findPackageRoot,
  TOKENFOLD_RELEASE_API,
  httpsGet,
  normalizeRtkVersion,
  ompPluginsDir,
  readTextIfExists,
  resolveTokenfoldBinary,
  resolveRtkBinary,
  RTK_RELEASE_API,
  sha256Hex,
  TERSIO_RELEASE_API,
  tersioDataPath,
} from '../extensions/shared/utils.ts';
import { patchState, readState, takeLegacy } from '../extensions/shared/state.ts';
import { refreshPrices } from '../extensions/shared/pricing.ts';
import { parseHostArg } from './hosts.ts';
import { CODEGRAPH_NPM_LATEST, installedCodegraphVersion, linkCodeGraphCli } from './codegraph-bundle.ts';
import { disableCodeGraphTelemetry, installCodeGraphBundle } from '../extensions/codegraph/install.ts';
import { readCodegraphDefault } from '../extensions/shared/plugin-settings.ts';
import { CAVEMAN_PIN } from './upstream.ts';

/** The entry when this CLI runs from a source checkout, linked or not: only a source tree holds `tersio.ts`. `TERSIO_UPDATE_AS_INSTALLED=1` lets the suite drive the npm path from a checkout. */
export function linkedCheckoutEntry(self = process.argv[1] ?? ''): string | null {
  if (!self || process.env.TERSIO_UPDATE_AS_INSTALLED === '1') return null;
  try {
    const real = realpathSync(self);
    return existsSync(path.join(findPackageRoot(path.dirname(real)), 'tersio.ts')) ? real : null;
  } catch {
    return null;
  }
}

const UPDATE_CHECK_TTL_MS = 6 * 60 * 60 * 1000;
/** How long one source gets before the check gives up on it. */
const LATEST_TIMEOUT_MS = 3000;

function newerThan(a: string, b: string): boolean {
  const pa = a
    .replace(/^v/, '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const pb = b
    .replace(/^v/, '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
}

/** The registry's latest tag. `TERSIO_UPDATE_URL` points it at a stub, the way the prices feed does. */
function updateUrl(): string {
  return process.env.TERSIO_UPDATE_URL || `https://registry.npmjs.org/${PACKAGE_NAME}/latest`;
}

/** The release feed, beside the registry: a tag lands there before npm serves it. */
function releasesUrl(): string {
  return process.env.TERSIO_RELEASES_URL || TERSIO_RELEASE_API;
}

/** One source's newest version, null when it did not answer. */
async function fetchLatestVersion(url: string, key: string): Promise<string | null> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), LATEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctl.signal, headers: { accept: 'application/json' } });
    if (!res.ok) return null;
    const body = parseJsonObject<Record<string, unknown>>(await res.text());
    const value = body?.[key];
    return typeof value === 'string' && value ? value.replace(/^v/, '') : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The newest release either source named, and the registry's own tag behind it. */
export interface LatestRelease {
  version: string;
  source: 'npm' | 'github';
  npm: string | null;
}

/** The newest release across the registry and the release feed; null when neither answers. */
export async function latestRelease(): Promise<LatestRelease | null> {
  const [npm, github] = await Promise.all([
    fetchLatestVersion(updateUrl(), 'version'),
    fetchLatestVersion(releasesUrl(), 'tag_name'),
  ]);
  if (!npm && !github) return null;
  // A tie goes to npm: that version is the one an install can reach.
  const fromGithub = !!github && (!npm || newerThan(github, npm));
  return {
    version: fromGithub ? (github as string) : (npm as string),
    source: fromGithub ? 'github' : 'npm',
    npm,
  };
}

// A newer version, null when up to date, 'unknown' when no source answered. Cached for a TTL unless force.
async function checkForUpdate(force = false): Promise<string | null | 'unknown'> {
  const cached =
    readState().updateCheck ??
    takeLegacy(tersioDataPath('update-check.json', 'tersio-update-check.json'), (raw) =>
      parseJsonObject<{ latest?: string; lastCheck?: number }>(raw),
    );
  const cacheFresh = typeof cached?.lastCheck === 'number' && Date.now() - cached.lastCheck < UPDATE_CHECK_TTL_MS;
  if (!force && cacheFresh && cached?.latest) return newerThan(cached.latest, PACKAGE_VERSION) ? cached.latest : null;

  const found = await latestRelease();
  if (found) {
    patchState({ updateCheck: { latest: found.version, source: found.source, npm: found.npm, lastCheck: Date.now() } });
    return newerThan(found.version, PACKAGE_VERSION) ? found.version : null;
  }
  // No source answered: a stale cache naming a newer release is actionable, else unknown, so none claim "latest".
  return cached?.latest && newerThan(cached.latest, PACKAGE_VERSION) ? cached.latest : 'unknown';
}

// Race a probe against a timeout; failures resolve null so nothing blocks.
async function settle<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work.then(
        (value) => value,
        () => null,
      ),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Inherited stdio, so a child spinner cannot corrupt this parent's.
async function execInherit(cmd: string, argv: string[]): Promise<void> {
  const code = await new Promise<number>((resolve, reject) => {
    const child = spawn(cmd, argv, { stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', resolve);
  });
  if (code !== 0) throw new Error(`${cmd} exited with code ${code}`);
}

/** The real path when the file exists, else the resolved one: both sides of the prefix test must agree on symlinks. */
function realOrResolved(target: string): string {
  const resolved = path.resolve(target);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** The package manager that installed the running CLI; each keeps its own copy, so updating the wrong one leaves the old CLI in place. */
export function installerManager(
  self = process.argv[1] ?? '',
  home = HOME,
): { cmd: string; args: (target: string) => string[]; label: string } {
  // `home` is a seam for tests: a runner has no installed copy, so the symlink there must be judged by the same rule.
  const bunRoot = path.join(
    realOrResolved(home),
    '.bun',
    'install',
    'global',
    'node_modules',
    ...PACKAGE_NAME.split('/'),
  );
  // The bin is a symlink into the global tree, so argv[1] is the link path; the target is what says who installed it.
  const real = realOrResolved(self);
  if (real.startsWith(bunRoot)) {
    return { cmd: BUN_BIN, args: (target) => ['install', '-g', `${PACKAGE_NAME}${target}`], label: 'bun' };
  }
  return {
    cmd: IS_WINDOWS ? process.env.ComSpec || 'cmd.exe' : NPM_BIN,
    args: (target) =>
      IS_WINDOWS
        ? [
            '/d',
            '/s',
            '/c',
            NPM_BIN,
            'install',
            '-g',
            `${PACKAGE_NAME}${target}`,
            '--no-audit',
            '--no-fund',
            '--prefer-online',
          ]
        : ['install', '-g', `${PACKAGE_NAME}${target}`, '--no-audit', '--no-fund', '--prefer-online'],
    label: 'npm',
  };
}

interface UpdatePlan {
  cli: string | null;
  cliSource: 'npm' | 'github' | null;
  npm: string | null;
  rtk: [string | null, string | null];
  tokenfold: [string | null, string | null];
  codegraph: [string | null, string | null];
  ruleLocal: string | null;
  // The rule bodies at the newest release; the tag names them, the hashes only decide staleness.
  rule: { tag: string; hashes: string } | null;
  ompProfileValid: boolean;
  // Bundled with tersio: the local copy, and the newest version npm serves.
  ponytail: string | null;
  ponytailLatest: string | null;
}

/** `tokenfold, version 0.42.0` and its release tags `v0.42.0` read the same version. */
function normalizeTokenfold(value: string | undefined): string | null {
  const normalized = String(value ?? '')
    .replace(/^tokenfold,\s*version\s*/i, '')
    .replace(/^v/i, '')
    .trim();
  return normalized || null;
}

/** The tag and the two upstream bodies at the newest release, so the plan compares against a published version. */
async function cavemanRemoteRule(signal: AbortSignal): Promise<{ tag: string; hashes: string } | null> {
  const tag = await cavemanRelease();
  if (!tag) return null;
  const texts = await Promise.all([
    httpsGet(`${CAVEMAN_RAW}/${tag}/${CAVEMAN_BODY_PATHS.ultra}`, { signal }),
    httpsGet(`${CAVEMAN_RAW}/${tag}/${CAVEMAN_BODY_PATHS.megacave}`, { signal }),
  ]);
  return { tag, hashes: texts.map((t) => sha256Hex(t).slice(0, 8)).join('+') };
}

// Current → latest per add-on. Probes are capped and nullable; the plan prints `unknown` for anything unreachable. rule.md ships with the release; only the tracked bodies can go stale.
const tersioRule = (pluginsDir: string, name: string) =>
  path.join(pluginsDir, 'node_modules', '@krtclcdy', 'tersio', 'extensions', 'caveman', name);

async function probeUpdatePlan(release: LatestRelease | null): Promise<UpdatePlan> {
  const rtkBin = resolveRtkBinary();
  // Ponytail ships inside this package; the separate sibling the old probe read was removed on install.
  const pluginsDir = ompPluginsDir();
  const ponytailPkg = pluginsDir
    ? path.join(pluginsDir, 'node_modules', '@krtclcdy', 'tersio', 'extensions', 'ponytail', 'package.json')
    : null;
  const controller = new AbortController();
  const tokenfoldBin = resolveTokenfoldBinary();
  // Probed beside the other add-ons; a missing or older bundle can be installed into Tersio's own cache.
  const codegraphLatest = settle(fetchLatestVersion(CODEGRAPH_NPM_LATEST, 'version'), 1500);
  const ponytailLatestProbe = settle(fetchLatestVersion('https://registry.npmjs.org/@dietrichgebert/ponytail/latest', 'version'), 1500);
  const [rtkLocal, rtkRelease, tokenfoldLocal, tokenfoldRelease, ruleLocal, ruleRemote, ponytailLocalText] =
    await Promise.all([
      settle(
        rtkBin
          ? execP(rtkBin, ['--version'], { timeout: 5000 }).then(
              (r) => normalizeRtkVersion(r.stdout.trim() || r.stderr.trim()) || null,
            )
          : Promise.resolve(null),
        6000,
      ),
      // `TERSIO_RTK_URL` points this at a stub, the same seam the update check and the doctor row use.
      settle(fetchLatestVersion(process.env.TERSIO_RTK_URL || RTK_RELEASE_API, 'tag_name'), 1500),
      settle(
        tokenfoldBin
          ? execP(tokenfoldBin, ['--version'], { timeout: 5000 }).then(
              (r) => normalizeTokenfold(r.stdout.trim() || r.stderr.trim()) || null,
            )
          : Promise.resolve(null),
        6000,
      ),
      settle(
        httpsGet(TOKENFOLD_RELEASE_API, { signal: controller.signal }).then((text) => {
          try {
            return normalizeTokenfold((JSON.parse(text) as { tag_name?: string }).tag_name) || null;
          } catch {
            return null;
          }
        }),
        1500,
      ),
      pluginsDir
        ? Promise.all([
            readTextIfExists(tersioRule(pluginsDir, 'rule-ultra.md')),
            readTextIfExists(tersioRule(pluginsDir, 'rule-megacave.md')),
          ]).then((texts) =>
            texts.every(Boolean) ? texts.map((t) => sha256Hex(t as string).slice(0, 8)).join('+') : null,
          )
        : Promise.resolve(null),
      // Caveman's probe chains the release feed and two body fetches, so it gets the exec-sized budget, not the 1.5s feed budget.
      pluginsDir ? settle(cavemanRemoteRule(controller.signal), 6000) : Promise.resolve(null),
      ponytailPkg ? readTextIfExists(ponytailPkg) : Promise.resolve(null),
    ]);
  controller.abort();
  return {
    cli: release?.version ?? null,
    cliSource: release?.source ?? null,
    npm: release?.npm ?? null,
    rtk: [rtkLocal, rtkRelease],
    tokenfold: [tokenfoldLocal, tokenfoldRelease],
    codegraph: [installedCodegraphVersion(), await codegraphLatest],
    ruleLocal,
    rule: ruleRemote,
    ompProfileValid: pluginsDir !== null,
    ponytail: ponytailLocalText ? (parseJsonObject<{ version?: string }>(ponytailLocalText)?.version ?? null) : null,
    ponytailLatest: await ponytailLatestProbe,
  };
}

// Every add-on prints a version jump when stale, "up to date" otherwise, and "unknown" when unreachable.
function planLines(plan: UpdatePlan): { stale: string[]; status: string[] } {
  const stale: string[] = [];
  const status: string[] = [];
  const push = (name: string, current: string | null, latest: string | null): void => {
    if (!current) status.push(`${name}: not installed`);
    else if (!latest) status.push(`${name}: ${current}`);
    else if (current === latest) status.push(`${name}: ${current} (up to date)`);
    else {
      status.push(`${name}: ${current} → ${latest}`);
      stale.push(`${name}: ${current} → ${latest}`);
    }
  };
  push('Tersio', PACKAGE_VERSION, plan.cli);
  // The feed can name a version npm has not served yet; the plan says which source won.
  if (plan.cliSource === 'github' && plan.npm && plan.cli && newerThan(plan.cli, plan.npm)) {
    status.push(`npm serves ${plan.npm}; the release feed has ${plan.cli}`);
  }
  // rtk updates through its own installer, so the drift is news, not a step this run performs.
  const [rtkNow, rtkNew] = plan.rtk;
  if (rtkNow && rtkNew && rtkNow !== rtkNew)
    status.push(`RTK binary: ${rtkNow}; ${rtkNew} is out — rtk updates itself`);
  else push('RTK binary', rtkNow, rtkNew);
  push('Tokenfold binary', plan.tokenfold[0], plan.tokenfold[1]);
  const [codegraphNow, codegraphNew] = plan.codegraph;
  if (!codegraphNow) status.push('CodeGraph bundle: not installed');
  else if (codegraphNew && newerThan(codegraphNew, codegraphNow))
    status.push(`CodeGraph bundle: ${codegraphNow} → ${codegraphNew}`);
  else status.push(`CodeGraph bundle: ${codegraphNow}${codegraphNew ? ' (up to date)' : ''}`);
  if (!plan.ompProfileValid) {
    status.push('OMP add-ons: unknown (invalid OMP profile)');
    return { stale, status };
  }
  // The rule body carries no version, so the tag recorded at pull time names it; the pin covers a fresh install.
  // Equal bodies at a newer tag mean only the recorded tag lags: the run below advances the stamp, so the line names the tag it settles on.
  const ruleCurrent = (readState().cavemanUpstream?.tag ?? CAVEMAN_PIN).replace(/^v/, '');
  const ruleLatest = plan.rule?.tag.replace(/^v/, '');
  const bodiesCurrent = Boolean(plan.ruleLocal && plan.rule && plan.ruleLocal === plan.rule.hashes);
  if (bodiesCurrent && ruleLatest && newerThan(ruleLatest, ruleCurrent))
    status.push(`Caveman rule: ${ruleCurrent} → ${ruleLatest} (bodies unchanged)`);
  else if (bodiesCurrent) status.push(`Caveman rule: ${ruleCurrent} (up to date)`);
  else if (plan.rule) {
    status.push(`Caveman rule: ${ruleCurrent} → ${ruleLatest}`);
    stale.push(`Caveman rule: ${ruleCurrent} → ${ruleLatest}`);
  } else if (plan.ruleLocal) status.push(`Caveman rule: ${ruleCurrent}`);
  else status.push('Caveman rule: not installed');
  if (plan.ponytail && plan.ponytailLatest && newerThan(plan.ponytailLatest, plan.ponytail))
    status.push(`Ponytail: ${plan.ponytail} → ${plan.ponytailLatest} (bundled with tersio)`);
  else if (plan.ponytail) status.push(`Ponytail: ${plan.ponytail} (bundled with tersio)`);
  else {
    status.push('Ponytail: missing → bundled reinstall');
    stale.push('Ponytail: missing → bundled reinstall');
  }
  return { stale, status };
}

async function runLatestUpdate(hostOverride?: string | string[] | null): Promise<boolean> {
  const forwardedArgs = ['--yes'];
  if (dryRun) forwardedArgs.push('--dry-run');
  if (verbose) forwardedArgs.push('--verbose');
  const requested = Array.isArray(hostOverride) ? hostOverride : hostOverride ? [hostOverride] : [];
  let fromArgs: string[] = [];
  try {
    const host = parseHostArg(args);
    if (host) fromArgs = [host];
  } catch (e) {
    console.error(`[fail] ${(e as Error).message}`);
    process.exitCode = 1;
    return false;
  }
  const targets = requested.length > 0 ? requested : fromArgs;
  const applyArgs = (host: string): string[] => [...forwardedArgs, '--host', host];
  // `--host` is the only way an update touches an agent; a bare run stops at the CLI.

  const npmCommand = IS_WINDOWS ? process.env.ComSpec || 'cmd.exe' : 'npm';
  // Refresh the copy that is actually running, or the old CLI stays on PATH and offers this again.
  const manager = installerManager();

  // `--prefer-online` beats the local cache, so a stale @latest cannot pin down.
  const release = await latestRelease();
  const cliLatest = release?.version ?? null;
  const target = cliLatest && /^\d+\.\d+\.\d+$/.test(cliLatest) ? `@${cliLatest}` : '@latest';

  const plan = await probeUpdatePlan(release);
  const { stale, status } = planLines(plan);
  const newerTarget = plan.cli ?? plan.npm;
  const cliStale = newerTarget !== null && newerThan(newerTarget, PACKAGE_VERSION);
  const addonStale = stale.filter((line) => !line.startsWith('Tersio'));
  const graphHosts = ['omp', 'pi', 'pig', 'opencode'] as const;
  // An unscoped update serves every agent, so a host that turns CodeGraph on keeps its bundle current even when the shared default is off.
  const graphEnabled =
    targets.length === 0
      ? graphHosts.some((name) => readCodegraphDefault(name) === 'on')
      : targets.some((host) => graphHosts.some((name) => name === host && readCodegraphDefault(name) === 'on'));
  const [graphCurrent, graphLatest] = plan.codegraph;
  const graphVersion = graphLatest && /^\d+\.\d+\.\d+$/.test(graphLatest) ? graphLatest : undefined;
  const graphUpdate =
    graphEnabled &&
    process.env.PI_OFFLINE !== '1' &&
    !process.env.CODEGRAPH_LIB_PATH &&
    (!graphCurrent || (graphVersion !== undefined && newerThan(graphVersion, graphCurrent)));
  /** False when the CodeGraph runtime update failed, so the run does not report success. */
  const updateCodegraph = async (): Promise<boolean> => {
    if (graphEnabled) await disableCodeGraphTelemetry();
    if (!graphUpdate) return true;
    try {
      const installed = await installCodeGraphBundle(graphVersion);
      console.log(`CodeGraph runtime ${installed} installed`);
      // A new bundle means a new bin path, so the ~/.local/bin link follows it.
      await linkCodeGraphCli();
      return true;
    } catch (error) {
      console.error(`[fail] CodeGraph runtime: ${(error as Error).message}`);
      process.exitCode = 1;
      return false;
    }
  };
  if (dryRun) {
    console.log(`tersio update (dry-run):\n  ${status.join('\n  ')}`);
    if (graphUpdate) sayTagged(`  [dry-run] would install CodeGraph runtime ${graphVersion ?? 'latest'}`);
    const linkedEntry = linkedCheckoutEntry();
    sayTagged(
      linkedEntry
        ? '  [dry-run] the CLI is linked to a checkout: no global install'
        : `  [dry-run] would run: ${manager.label} install -g ${PACKAGE_NAME}${target}`,
    );
    if (targets.length > 0) {
      for (const host of targets)
        sayTagged(
          linkedEntry
            ? `  [dry-run] would run: ${process.execPath} ${linkedEntry} --apply-update ${applyArgs(host).join(' ')}`
            : `  [dry-run] would delegate: npm exec --yes --prefer-online --package=${PACKAGE_NAME}${target} -- tersio --apply-update ${applyArgs(host).join(' ')}`,
        );
    } else {
      sayTagged(
        '  [dry-run] the CLI is the target; extensions and add-ons refresh per agent: tersio update --host <agent>',
      );
    }
    return true;
  }
  // Bodies already match the newest release, so only the recorded tag lags: advance it, as the in-session updater does.
  if (plan.ruleLocal && plan.rule && plan.ruleLocal === plan.rule.hashes) {
    const recorded = readState().cavemanUpstream?.tag ?? CAVEMAN_PIN;
    if (newerThan(plan.rule.tag, recorded)) patchState({ cavemanUpstream: { tag: plan.rule.tag, at: Date.now() } });
  }
  console.log(status.join('\n'));
  if (targets.length === 0 && !cliStale) {
    const graphOk = await updateCodegraph();
    if (addonStale.length > 0)
      console.log('The CLI is up to date; extensions and add-ons refresh per agent: tersio update --host <agent>.');
    return graphOk;
  }
  // The published CLI cannot carry unshipped changes, and a global install would replace the link.
  const sourceEntry = linkedCheckoutEntry();
  if (sourceEntry) {
    const checkout = findPackageRoot(path.dirname(sourceEntry));
    try {
      for (const host of targets)
        await execInherit(process.execPath, [sourceEntry, '--apply-update', ...applyArgs(host)]);
    } catch (e) {
      console.error(`[fail] Could not run ${sourceEntry}: ${(e as Error).message}`);
      process.exitCode = 1;
      return false;
    }
    const graphOk = await updateCodegraph();
    console.log(
      targets.length > 0
        ? `Done — add-ons updated from the checkout at ${checkout} for ${targets.length} agent${targets.length === 1 ? '' : 's'}.`
        : `This CLI runs from the checkout at ${checkout}, so nothing was installed. Update it there: git pull, then bun run build.`,
    );
    await refreshPrices().catch(() => {
      /* pricing is best-effort */
    });
    return graphOk;
  }
  if (targets.length === 0) console.log('Updating Tersio');

  // Broken payloads (v2.20.0) crash on boot — smoke-check the target before touching anything installed.
  const smokeArgs = IS_WINDOWS
    ? [
        '/d',
        '/s',
        '/c',
        'npm',
        'exec',
        '--yes',
        '--prefer-online',
        `--package=${PACKAGE_NAME}${target}`,
        '--',
        PACKAGE_BIN,
        '--version',
      ]
    : ['exec', '--yes', '--prefer-online', `--package=${PACKAGE_NAME}${target}`, '--', PACKAGE_BIN, '--version'];
  try {
    await execP(npmCommand, smokeArgs, {
      timeout: 120000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      shell: false,
    });
  } catch (e) {
    console.error(
      `[fail] Update payload ${PACKAGE_NAME}${target} failed its smoke check — staying on ${PACKAGE_VERSION}.`,
    );
    console.error(`[fail] ${(e as Error).message.split('\n')[0]}`);
    if (release?.source === 'github')
      console.error(`[hint] The release feed has ${release.version}; npm may not serve it yet.`);
    console.error(
      `[hint] Retry once released fixed; manual: npm install -g ${PACKAGE_NAME}@latest --no-audit --no-fund --prefer-online`,
    );
    process.exitCode = 1;
    return false;
  }

  // The npx delegation below only refreshes the host-side files; the global CLI keeps its old version until this runs.
  try {
    const globalResult = await execNetwork(
      `Updating global Tersio CLI to ${PACKAGE_NAME}${target}`,
      manager.cmd,
      manager.args(target),
      {
        timeout: 300000,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
        shell: false,
      },
    );
    // The package manager echoes its own added/changed summary; only failures surface here.
    if (globalResult.stderr) process.stderr.write(globalResult.stderr);
  } catch (e) {
    // The agents must not move ahead of a CLI that stayed old, so the run stops here.
    sayTagged(`  [fail] Global CLI update failed: ${(e as Error).message}`);
    sayTagged(`  [hint] Manual: ${manager.label} install -g ${PACKAGE_NAME}${target}`);
    process.exitCode = 1;
    return false;
  }
  const graphOk = await updateCodegraph();

  // No host: the global install above is the whole run, and the add-ons stay as they are.
  if (targets.length === 0) {
    console.log(
      `Done — tersio ${plan.cli ?? PACKAGE_VERSION} updated. Extensions and add-ons refresh per agent: tersio update --host <agent>.`,
    );
    try {
      await refreshPrices();
    } catch {
        /* pricing is best-effort; update already succeeded */
    }
    return graphOk;
  }

  // Inherited stdio, no outer spinner; the quiet installer runs, so this parent owns the plan line and closing summary.
  try {
    for (const host of targets) {
      const npmArgs = [
        'exec',
        '--yes',
        '--prefer-online',
        `--package=${PACKAGE_NAME}${target}`,
        '--',
        PACKAGE_BIN,
        '--apply-update',
        ...applyArgs(host),
      ];
      const npmCommandArgs = IS_WINDOWS ? ['/d', '/s', '/c', 'npm', ...npmArgs] : npmArgs;
      await execInherit(npmCommand, npmCommandArgs);
    }
    console.log(
      `Done — tersio ${plan.cli ?? PACKAGE_VERSION} and add-ons updated for ${targets.length} agent${targets.length === 1 ? '' : 's'}.`,
    );
    if (!dryRun) {
      try {
        await refreshPrices();
      } catch {
        /* pricing is best-effort; update already succeeded */
      }
    }
  } catch (e) {
    const err = e as Error;
    console.error(`[fail] Could not run ${PACKAGE_NAME}${target}: ${err.message}`);
    process.exitCode = 1;
    return false;
  }
  return graphOk;
}
export { checkForUpdate, newerThan, runLatestUpdate };

/** Refresh the selected binaries: Tersio owns tokenfold and codegraph bundles; rtk, caveman, and ponytail update through their own paths. */
export async function updateSelectedBinaries(names: readonly string[]): Promise<boolean> {
  let ok = true;
  for (const raw of names) {
    const name = raw.trim().toLowerCase();
    if (name === 'tokenfold') {
      try {
        const { installTokenfoldBundle } = await import('../extensions/tokenfold/install.ts');
        const version = await installTokenfoldBundle();
        console.log(`Tokenfold bundle ${version} installed`);
      } catch (error) {
        ok = false;
        console.error(`[fail] Tokenfold: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (name === 'codegraph') {
      try {
        await disableCodeGraphTelemetry();
        const version = await installCodeGraphBundle();
        await linkCodeGraphCli();
        console.log(`CodeGraph runtime ${version} installed`);
      } catch (error) {
        ok = false;
        console.error(`[fail] CodeGraph: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (name === 'rtk') {
      console.log('RTK binary: rtk updates itself with its own installer; Tersio only binds it.');
    } else if (name === 'caveman') {
      console.log('Caveman rule: refresh it per agent with tersio update --host <agent>.');
    } else if (name === 'ponytail') {
      try {
        const version = await updatePonytail();
        console.log(`Ponytail ${version} installed`);
      } catch (error) {
        ok = false;
        console.error(`[fail] Ponytail: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else {
      ok = false;
      console.error(`[fail] unknown binary: ${raw}`);
    }
  }
  return ok;
}

/** True when a local version is behind the newest release. */
function isStale(now: string | null, next: string | null): boolean {
  return Boolean(now && next && newerThan(next, now));
}

/** Current and newest version per binary, so the interactive picker can show what is stale. */
export async function binaryUpdateStatus(): Promise<Array<{ name: string; current: string | null; latest: string | null; stale: boolean }>> {
  const release = await latestRelease();
  const plan = await probeUpdatePlan(release);
  return [
    { name: 'tokenfold', current: plan.tokenfold[0], latest: plan.tokenfold[1], stale: isStale(plan.tokenfold[0], plan.tokenfold[1]) },
    { name: 'codegraph', current: plan.codegraph[0], latest: plan.codegraph[1], stale: isStale(plan.codegraph[0], plan.codegraph[1]) },
    { name: 'rtk', current: plan.rtk[0], latest: plan.rtk[1], stale: isStale(plan.rtk[0], plan.rtk[1]) },
    { name: 'caveman', current: plan.ruleLocal ? plan.rule?.tag ?? CAVEMAN_PIN : null, latest: plan.rule?.tag ?? null, stale: Boolean(plan.ruleLocal && plan.rule && plan.ruleLocal !== plan.rule.hashes) },
    { name: 'ponytail', current: plan.ponytail, latest: plan.ponytailLatest ?? plan.ponytail, stale: !plan.ponytail || isStale(plan.ponytail, plan.ponytailLatest) },
  ];
}

/** Fetch the newest @dietrichgebert/ponytail package and copy its files over the vendored copy, keeping Tersio's TypeScript forks. */
export async function updatePonytail(): Promise<string> {
  const { promises: fsp } = await import('node:fs');
  const os = await import('node:os');
  const { execFile: execFileCb } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFile = promisify(execFileCb);
  const metaRes = await fetch('https://registry.npmjs.org/@dietrichgebert/ponytail/latest');
  if (!metaRes.ok) throw new Error(`npm registry answered ${metaRes.status}`);
  const meta = (await metaRes.json()) as { version?: string; dist?: { tarball?: string } };
  const version = meta.version;
  const tarball = meta.dist?.tarball;
  if (!version || !tarball) throw new Error('npm metadata has no version or tarball');
  const bytes = Buffer.from(await (await fetch(tarball)).arrayBuffer());
  const stage = await fsp.mkdtemp(path.join(os.tmpdir(), 'tersio-ponytail-'));
  try {
    const archive = path.join(stage, 'pkg.tgz');
    await fsp.writeFile(archive, bytes);
    await execFile('tar', ['-xzf', archive, '-C', stage]);
    const pkgRoot = path.join(stage, 'package');
    const target = path.join(findPackageRoot(path.dirname(process.argv[1] ?? '.')), 'extensions', 'ponytail');
    // Only the files Tersio ships: the skills and the licence. The TypeScript hooks and the
    // pi extension are Tersio forks, and the rest of the package is not part of our tree.
    const allowed = new Set<string>([
      'LICENSE',
      ...['ponytail', 'ponytail-audit', 'ponytail-debt', 'ponytail-gain', 'ponytail-help', 'ponytail-review'].map(
        (name) => `skills/${name}/SKILL.md`,
      ),
    ]);
    for (const rel of allowed) {
      const source = path.join(pkgRoot, ...rel.split('/'));
      try {
        await fsp.access(source);
      } catch {
        continue;
      }
      const out = path.join(target, ...rel.split('/'));
      await fsp.mkdir(path.dirname(out), { recursive: true });
      await fsp.copyFile(source, out);
    }
    const pkgFile = path.join(target, 'package.json');
    try {
      const pkg = JSON.parse(await fsp.readFile(pkgFile, 'utf8')) as Record<string, unknown>;
      pkg.version = version;
      await fsp.writeFile(pkgFile, `${JSON.stringify(pkg, null, 2)}
`);
    } catch {
      /* a missing manifest still leaves the copied files */
    }
    return version;
  } finally {
    await fsp.rm(stage, { recursive: true, force: true });
  }
}
