// cli/doctor.ts — installation health checks.
import {execFileSync} from 'node:child_process';
import {existsSync, promises as fs, readdirSync, statSync} from 'node:fs';
import path from 'node:path';
import {
    args,
    BUN_BIN_DIR,
    dryRun,
    execP,
    fix,
    HOME,
    OMP_BIN,
    PACKAGE_VERSION,
    relTime,
    yes,
} from './common.ts';
import {CODEGRAPH_NPM_LATEST, installedCodegraphVersion} from './codegraph-bundle.ts';
import {
    CODEGRAPH_HOSTS,
    effectiveLitellmCompression,
    litellmGatewayWanted,
    readCodegraphDefault,
    readCodegraphSync,
    readRtkDefault,
} from '../extensions/shared/plugin-settings.ts';
import {findRepoRoot} from '../extensions/codegraph/shared.ts';
import {gatewayStatus, litellmGatewaySettings, validateGatewayConfig} from '../extensions/shared/litellm-runtime.ts';
import {tokenfoldProxyUrl} from '../extensions/shared/tokenfold-proxy.ts';
import type {DetectedHost} from './hosts.ts';
import {
    detectHosts,
    dshPackageDir,
    hostAgentInfoAsync,
    hostExtensionsDir,
    ompPackageDir,
    ompPackageLink,
    pigPonytailPackageDir,
    piPonytailPackageDir,
} from './hosts.ts';
import {
    EXT_DIR,
    GENERATED_TREE_FILES,
    isObsoleteTreeFile,
    ownedRetiredFiles,
    PI_PONYTAIL_FILES,
    PONYTAIL_BUNDLE_FILES,
    PONYTAIL_VERSION,
    TREE_PSTACK_FILES,
    treeFilesFor,
    treeFileText,
    treeIdFor,
} from './manifest.ts';
import {askInteractiveChoice, askInteractiveConfirm, runInteractivePhase} from './interactive.ts';
import {usageDbPath} from '../extensions/shared/usage-store.ts';

import {
    fileContains,
    litellmRoleIds,
    normalizeRtkVersion,
    ompAgentDir,
    piAgentDir,
    pigAgentDir,
    readTextIfExists,
    resolveTokenfoldBinary,
    resolveHostBinary,
    resolveRtkBinary,
    RTK_RELEASE_API,
    ruleBodyProblem,
    shimCommand,
} from '../extensions/shared/utils.ts';
import {sqliteScript, statsDbPath} from '../extensions/shared/agent-stats.ts';
import {OMP_SUBAGENT_MARKER} from '../extensions/shared/session-state.ts';
import {hostCap, isPluginHost} from '../extensions/shared/host-caps.ts';
import {
    tersioMcpConfigured,
    tersioMcpFile,
    tersioMcpMissingPath,
    tersioMcpStale,
} from '../extensions/shared/mcp-config.ts';
// One definition, in the module that runs the repairs, so the menu and the parser cannot drift.
import type {FixRequest, FixTarget} from './doctor-fix.ts';
import {serviceRunning, serviceStateAsync} from './doctor-fix.ts';
import {readState} from '../extensions/shared/state.ts';
import {CAVEMAN_PIN} from './upstream.ts';
import {newerThan} from './update.ts';

/** Bytes at the scale a transcript gap reads in: `5.6M`, not `5571992`. */
function shortBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)}G`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)}M`;
  if (bytes >= 1e3) return `${Math.round(bytes / 1e3)}K`;
  return `${bytes}B`;
}

/** What a stale file needs: a newer upstream body is a review, an older install is an install. */
export function cavemanBodyHint(): string {
  const tag = readState().cavemanUpstream?.tag;
  if (tag && newerThan(tag, CAVEMAN_PIN)) {
    return `the installed body is from ${tag}, this build ships ${CAVEMAN_PIN.replace(/^v/, '')} — review the diff and bump the pin in cli/upstream.ts`;
  }
  return 'run: tersio install --host <host>';
}

interface DoctorSummary {
  ok: number;
  warn: number;
  missing: number;
}

/** Zero-padded two-digit number, for the doctor's date rows. */
function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function absDate(ms: number): string {
  const d = new Date(ms);
  const h24 = d.getHours();
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}-${d.getFullYear()}, ${pad2(h24 % 12 || 12)}:${pad2(d.getMinutes())} ${h24 >= 12 ? 'PM' : 'AM'}`;
}

// An unused host is not a fault: out of the tally, carrying only the agent version when one answers.
function reportHost(label: string, detail: string): void {
  console.log(`  —  ${label}${detail ? `: ${detail}` : ''} (not installed)`);
}

// A missing optional tool keeps the old spelling; its detail names the manual install.
function reportUnused(label: string, detail: string): void {
  console.log(`  —  ${label}: not installed ${detail}`);
}

const TOKENFOLD_SENTINEL = 'FATAL checkout failed order=8841';
const LOOPBACK_HOSTS: Record<string, true> = { '127.0.0.1': true, localhost: true, '[::1]': true };

/** BENCHMARK §9's payload: 200 log lines, one FATAL line that compression must keep. */
function tokenfoldEffectPayload(): string {
  const lines = Array.from({ length: 200 }, (_, i) => {
    const minute = String(i).padStart(2, '0');
    const req = String(i).padStart(4, '0');
    return (
      `2026-11-03T10:${minute}:00Z INFO request_id=req-${req} user=u${i % 7} status=200 ` +
      `latency_ms=${i % 120} path=/api/v1/items`
    );
  });
  lines[67] = `2026-11-03T10:01:07Z ${TOKENFOLD_SENTINEL}`;
  const content = `Keep the FATAL line.\n${lines.join('\n')}`;
  return JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content }], config: {} });
}

type CompressAnswer = { before: number; after: number; messages: unknown[]; transforms: unknown[] };

function compressAnswer(body: unknown): CompressAnswer | null {
  if (typeof body !== 'object' || body === null) return null;
  if (
    !('tokens_before' in body) ||
    !('tokens_after' in body) ||
    !('messages' in body) ||
    !('transforms_applied' in body)
  )
    return null;
  const { tokens_before: before, tokens_after: after, messages, transforms_applied: transforms } = body;
  if (
    typeof before !== 'number' ||
    typeof after !== 'number' ||
    !Array.isArray(messages) ||
    !Array.isArray(transforms)
  )
    return null;
  return { before, after, messages, transforms };
}

type TokenfoldEffect = { kind: 'ok' | 'fail'; detail: string } | { kind: 'skip'; reason: string };

/**
 * Compresses the §9 payload on a loopback tokenfold proxy. Only a readable answer can fail; anything else skips.
 * The proxy records this call in its own request log, as it does every `/v1/compress`; it has no way to ask for an
 * unrecorded one, so each `tersio doctor` run adds one entry to Tokenfold's history.
 */
async function tokenfoldEffect(proxyUrl: string): Promise<TokenfoldEffect> {
  let target: URL;
  try {
    target = new URL('/v1/compress', proxyUrl);
  } catch {
    return { kind: 'skip', reason: `${proxyUrl} is not a URL` };
  }
  if (!Object.hasOwn(LOOPBACK_HOSTS, target.hostname))
    return { kind: 'skip', reason: `${target.origin} is not loopback` };
  let res: Response;
  try {
    res = await fetch(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: tokenfoldEffectPayload(),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    return { kind: 'skip', reason: `no answer from ${target.origin}` };
  }
  if (!res.ok) return { kind: 'skip', reason: `HTTP ${res.status} from ${target.pathname}` };
  const answer = compressAnswer(await res.json().catch(() => null));
  if (answer === null) return { kind: 'skip', reason: 'answer has no compress fields' };
  const counts = `tokens ${answer.before}->${answer.after}`;
  if (answer.after >= answer.before) return { kind: 'fail', detail: `${counts}, no drop` };
  // Fewer tokens with no transform named is not compression Tokenfold claims to have done, so it cannot pass.
  if (answer.transforms.length === 0) return { kind: 'fail', detail: `${counts}, no transform applied` };
  if (!JSON.stringify(answer.messages).includes(TOKENFOLD_SENTINEL))
    return { kind: 'fail', detail: `${counts}, sentinel line lost` };
  const saved = Math.round((1 - answer.after / answer.before) * 100);
  return { kind: 'ok', detail: `${counts} (-${saved}%), sentinel kept` };
}

/** The legacy installer hook at `<omp>/extensions/rtk.ts`, when Tersio's rtk hook is on for omp: both rewrite bash. */
function duplicateRtkHook(ompDir: string | null, rtkOn: boolean): string | null {
  if (ompDir === null || !rtkOn) return null;
  const legacy = path.join(ompDir, 'extensions', 'rtk.ts');
  return existsSync(legacy) ? legacy : null;
}

// Session defaults come from tersio's store; naming the source keeps a harness from reading as a second default.

async function runDoctor(recheck = false): Promise<DoctorSummary> {
  console.log('\n=== Tersio Doctor ===');

  // OMP loads the plugin from its plugins dir; pi from its npm dir, per its settings.json.
  const rtkBin = resolveRtkBinary();
  // Tokenfold is the user's own opt-in install, so the row only reports it and never installs.
  const tokenfoldBin = resolveTokenfoldBinary();
  // OpenCode's own binary, when installed: `~/.opencode/bin` first, then PATH.
  const opencodeBin = resolveHostBinary('opencode', path.join(HOME, '.opencode', 'bin'));
  // One source for the installed plugin path, so the doctor follows a package rename.
  const ompDir = ompAgentDir();
  const tersioPluginDir = ompDir ? ompPackageDir() : path.dirname(EXT_DIR);
  const ompLink = ompDir ? ompPackageLink() : null;

  // Ponytail rides inside this tree: one vendored copy, and the fork ships index.ts while an older package holds index.js.
  const ponytailIndex =
    ['index.ts', 'index.js']
      .map((base) => path.join(tersioPluginDir, 'extensions', 'ponytail', 'pi-extension', base))
      .find((at) => existsSync(at)) ?? path.join(tersioPluginDir, 'extensions', 'ponytail', 'pi-extension', 'index.ts');
  const cavemanIndex = path.join(tersioPluginDir, 'extensions', 'caveman', 'index.ts');
  const cavemanRule = (name: string) => path.join(tersioPluginDir, 'extensions', 'caveman', name);
  // The pstack body is a Tersio fork with no remote, so the check proves it is usable, not current.
  const pstackRule = path.join(tersioPluginDir, 'extensions', 'pstack', 'rule.md');
  const rtkIndex = path.join(tersioPluginDir, 'extensions', 'rtk', 'session.ts');
  const updaterIndex = path.join(tersioPluginDir, 'extensions', 'shared', 'updater.ts');

  // Probes start concurrently and report in fixed order as data settles; each resolves instead of rejecting.
  const hosts = detectHosts();
  const hostInfoProbes = hosts.map(async (host) => [host.id, await hostAgentInfoAsync(host.id)] as const);
  const subagentGapProbe = subagentMarkerStatus(ompBinary());

  // Only hosts with their own copy are compared: omp's copy is the reference. Paths hang off the package root.
  const ponytailLoads: Record<string, { dir: string; files: readonly string[] }> = {
    pi: { dir: piPonytailPackageDir(piAgentDir()), files: PI_PONYTAIL_FILES },
    pig: { dir: pigPonytailPackageDir(pigAgentDir()), files: PI_PONYTAIL_FILES },
    opencode: { dir: path.join(hostExtensionsDir('opencode'), 'ponytail-bundle'), files: PONYTAIL_BUNDLE_FILES },
    // The dsh bundle mounts the whole tersio package, so its Ponytail copy rides inside it.
    dsh: { dir: path.join(dshPackageDir(), 'extensions', 'ponytail'), files: PI_PONYTAIL_FILES },
  };
  // One hook cannot stand for the set: 5.1 and 5.2 ship the same instructions file and differ inside a skill.
  const ponytailStale: string[] = [];
  const ponytailSource = path.join(tersioPluginDir, 'extensions', 'ponytail');
  for (const host of hosts.filter((h) => h.installed && !isPluginHost(h.id))) {
    const copy = ponytailLoads[host.id];
    if (!copy) continue;
    for (const rel of copy.files) {
      const ref = await readTextIfExists(path.join(ponytailSource, ...rel.split('/')));
      if (ref === null) continue;
      const theirs = await readTextIfExists(path.join(copy.dir, ...rel.split('/')));
      if (theirs !== ref) ponytailStale.push(`${host.id}/${rel}`);
    }
  }
  // One comparison per read file catches three directions: dropped, not received, debris left under a dropped name.
  const treeStale: string[] = [];
  const treeMissing: string[] = [];
  const treeOrphan: string[] = [];
  // The tree a host loads: omp reads the plugin package, every other host its own directory.
  const treeBaseFor = (host: DetectedHost): string =>
    host.id === 'omp' ? path.join(tersioPluginDir, 'extensions') : hostExtensionsDir(host.id);
  // Only an install this build recognises is compared; a partial tree is debris, and the host row already names the command that clears it.
  for (const host of hosts.filter((h) => h.installed)) {
    if (isPluginHost(host.id) || (host.id === 'omp' && ompLink !== null)) continue;
    const treeId = treeIdFor(host.id);
    const base = treeBaseFor(host);
    const owned = ownedRetiredFiles(base);
    let onDisk = new Set(hostTreeFiles(base).filter((rel) => path.extname(rel) !== '.js'));
    // The dsh bundle is the whole tersio package: only its own subpath is Tersio's to judge, so the package's other files (the OpenCode entry, the mode trees) never read as debris.
    if (treeId === 'dsh') onDisk = new Set([...onDisk].filter((rel) => rel.startsWith('dsh/')));
    const expected = new Set(treeFilesFor(treeId));
    const every = new Set([...onDisk, ...expected]);
    for (const rel of every) {
      // Reference is this CLI's own definition, not `tersioPluginDir`, which compares the tree to itself.
      const reference = treeFileText(rel);
      const at = path.join(base, ...rel.split('/'));
      // One debris definition for detection and repair, so a row can only name what a repair removes.
      if (isObsoleteTreeFile(rel, treeId, owned)) treeOrphan.push(`${host.id}/${rel}`);
      else if (!expected.has(rel)) continue;
      else if (!onDisk.has(rel)) treeMissing.push(`${host.id}/${rel}`);
      // No reference means this build dropped the entry: debris, not a mismatch.
      else if (reference === null) continue;
      else {
        const theirs = await readTextIfExists(at);
        if (theirs === null) treeMissing.push(`${host.id}/${rel}`);
        else if (theirs !== reference) treeStale.push(`${host.id}/${rel}`);
      }
    }
  }
  // A host reading as installed whose tree is short of this build's declared files: the pair loop above cannot see a file that is absent on both sides.
  const unwrittenTreeFiles = async (): Promise<string[]> => {
    const out: string[] = [];
    for (const host of hosts.filter((h) => h.installed)) {
      if (isPluginHost(host.id) || (host.id === 'omp' && ompLink !== null)) continue;
      const treeId = treeIdFor(host.id);
      const base = treeBaseFor(host);
      for (const rel of treeFilesFor(treeId)) {
        if (existsSync(path.join(base, ...rel.split('/')))) continue;
        if (GENERATED_TREE_FILES[rel] !== undefined) continue;
        out.push(`${host.id}/${rel}`);
      }
    }
    return out;
  };
  const probes = {
    ompPkgText: ompDir ? readTextIfExists(path.join(tersioPluginDir, 'package.json')) : Promise.resolve(null),
    configText: ompDir ? readTextIfExists(path.join(ompDir, 'config.yml')) : Promise.resolve(null),
    ponytailPkgText: readTextIfExists(ponytailIndex),
    cavemanIndexText: readTextIfExists(cavemanIndex),
    cavemanRuleText: readTextIfExists(cavemanRule('rule.md')),
    cavemanLiteText: readTextIfExists(cavemanRule('rule-lite.md')),
    cavemanMegacaveLiteText: readTextIfExists(cavemanRule('rule-megacave-lite.md')),
    cavemanMegacaveUltraText: readTextIfExists(cavemanRule('rule-megacave-ultra.md')),
    cavemanUltraText: readTextIfExists(cavemanRule('rule-ultra.md')),
    cavemanMegacaveText: readTextIfExists(cavemanRule('rule-megacave.md')),
    pstackRuleText: readTextIfExists(pstackRule),
    pstackTreeFiles: Promise.all(
      TREE_PSTACK_FILES.map((rel) => readTextIfExists(path.join(tersioPluginDir, 'extensions', ...rel.split('/')))),
    ),
    rtkIndexText: readTextIfExists(rtkIndex),
    updaterIndexText: readTextIfExists(updaterIndex),
    rtkMtime: rtkBin ? fs.stat(rtkBin).catch(() => null) : Promise.resolve(null),
    ruleMtime: fs.stat(cavemanRule('rule.md')).catch(() => null),
    ponytailMtime: fs.stat(ponytailIndex).catch(() => null),
  };
  const rtkVersionProbe: Promise<string | null> = rtkBin
    ? execP(rtkBin, ['--version'], { timeout: 5000 }).then(
        (r) => r.stdout.trim() || r.stderr.trim() || null,
        (e) => {
          const err = e as { stdout?: string; stderr?: string };
          return err.stdout?.trim() || err.stderr?.trim() || null;
        },
      )
    : Promise.resolve(null);
  const tokenfoldVersionProbe: Promise<string | null> = tokenfoldBin
    ? execP(tokenfoldBin, ['--version'], { timeout: 5000 }).then(
        (r) => r.stdout.trim() || r.stderr.trim() || null,
        (e) => {
          const err = e as { stdout?: string; stderr?: string };
          return err.stdout?.trim() || err.stderr?.trim() || null;
        },
      )
    : Promise.resolve(null);
  // A manager that lost its daemonized process reads stopped, while the orphan still holds the port.
  const opencodeServiceProbe: Promise<{ status: string; live: boolean } | null> = opencodeBin
    ? serviceStateAsync()
    : Promise.resolve(null);
  const [
    [_ompPkgText, configText],
    [_cavemanIndexText, _rtkIndexText, _updaterIndexText, ponytailPkgText],
    [
      cavemanRuleText,
      cavemanLiteText,
      cavemanMegacaveLiteText,
      cavemanMegacaveUltraText,
      cavemanUltraText,
      cavemanMegacaveText,
      pstackRuleText,
      pstackTreeFiles,
      ruleMtime,
      rtkMtime,
      rtkVersion,
      ponytailMtime,
      tokenfoldVersionRaw,
    ],
    opencodeService,
  ] = await runInteractivePhase('Checking installation', () =>
    Promise.all([
      Promise.all([probes.ompPkgText, probes.configText]),
      Promise.all([probes.cavemanIndexText, probes.rtkIndexText, probes.updaterIndexText, probes.ponytailPkgText]),
      Promise.all([
        probes.cavemanRuleText,
        probes.cavemanLiteText,
        probes.cavemanMegacaveLiteText,
        probes.cavemanMegacaveUltraText,
        probes.cavemanUltraText,
        probes.cavemanMegacaveText,
        probes.pstackRuleText,
        probes.pstackTreeFiles,
        probes.ruleMtime,
        probes.rtkMtime,
        rtkVersionProbe,
        probes.ponytailMtime,
        tokenfoldVersionProbe,
      ]),
      opencodeServiceProbe,
    ]),
  );

  // Success rows stay quiet (no path echoes); failures print the expected path or fix so they stay actionable.
  const tally = { ok: 0, missing: 0, warn: 0 };
  let manualRows = 0;
  const warnings: Array<{ label: string; detail: string }> = [];
  function check(label: string, ok: boolean, detail = '', manual = false): void {
    if (ok) {
      tally.ok++;
      console.log(`  ✅ ${label}: ok${detail ? ` ${detail}` : ''}`);
    } else {
      tally.missing++;
      if (manual) manualRows++;
      console.log(`  ❌ ${label}: MISSING${detail ? ` ${detail}` : ''}`);
    }
  }
  function warnLine(label: string, detail: string, manual = false): void {
    tally.warn++;
    if (manual) manualRows++;
    warnings.push({ label, detail });
  }
  function flushWarnings(): void {
    if (warnings.length === 0) return;
    section('Warnings');
    for (const warning of warnings) console.log(`  ⚠️ ${warning.label}: warn ${warning.detail}`);
  }
  if (!ompDir) warnLine('Oh My Pi profile', 'Invalid OMP profile; OMP checks are unavailable', true);

  section('Platform');
  // The CLI boots on node, then hands off to bun; bun reports its compat number in process.version, so a bare `node vX` would name the wrong runtime.
  const runtime = process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`;
  check('Platform', true, `${process.platform}/${process.arch} · ${runtime}`);
  console.log(`  Usage DB: ${usageDbPath()} (local only)`);

  section('Hosts');
  const hostInfo = new Map(await Promise.all(hostInfoProbes));
  for (const host of hosts) {
    const agent = hostInfo.get(host.id) ?? { present: false, version: null };
    const agentDetail = agent.version ? `v${agent.version}` : '';
    if (!host.installed) {
      reportHost(host.label, agentDetail);
      continue;
    }
    check(host.label, true, [agentDetail, '(installed)'].filter(Boolean).join(' '));
    // The MCP entry is a second file an install writes; a tool that never appears starts here.
    const mcpScope = host.id === 'opencode' ? 'global config: ' : '';
    if (!tersioMcpConfigured(host.id)) {
      warnLine(
        `${host.label} MCP`,
        mcpScope +
          (hostCap(host.id)?.mcp != null
            ? `not wired — run: tersio install --host ${host.id}`
            : 'the bundle patch did not mount'),
        true,
      );
    } else {
      // A present entry can still name another copy of the CLI (registry, old checkout).
      // The launcher differs, not necessarily the copy: a moved bun or a source-vs-dist entry
      // reads the same way, so the row names the symptom and the repair.
      if (tersioMcpStale(host.id))
        warnLine(`${host.label} MCP`, `${mcpScope}launcher differs from this CLI — run: tersio doctor --fix mcp`);
      const missingPath = tersioMcpMissingPath(host.id);
      if (missingPath)
        warnLine(
          `${host.label} MCP`,
          `${mcpScope}configured path does not exist: ${missingPath} — check ${tersioMcpFile(host.id, missingPath)}`,
          true,
        );
    }
  }

  // A version apart means Oh My Pi can load a tree of two releases.
  const ompHost = hosts.find((host) => host.id === 'omp');
  if (ompHost?.version && ompHost.version !== PACKAGE_VERSION) {
    warnLine(
      'Oh My Pi plugin version',
      `v${ompHost.version} while this CLI is v${PACKAGE_VERSION} — run: tersio install --host omp`,
    );
  }

  // A healthy service adds no row: the host row already names the install, and this row only shows when the manager's report and the live process disagree.
  if (opencodeService) {
    const running = serviceRunning(opencodeService.status);
    if (!running && opencodeService.live) {
      warnLine(
        'OpenCode service',
        `a serve process is alive but the service reads ${opencodeService.status} — run: tersio doctor --fix service`,
      );
    } else if (running && !opencodeService.live) {
      warnLine(
        'OpenCode service',
        'the service reports running but no serve process is alive — run: tersio doctor --fix service',
      );
    }
  }

  // Pages read omp's own index, which advances only while an omp process owns it, so a stall reads as empty.
  const indexLag = statsIndexLag();
  if (indexLag) warnLine('Oh My Pi stats index', indexLag);

  section('Add-ons');
  if (ompDir) {
    const ruleAge = ruleMtime
      ? `(updated ${relTime(Date.now() - ruleMtime.mtimeMs)} · ${absDate(ruleMtime.mtimeMs)})`
      : '';
    const cavemanRules = [
      ['rule.md', cavemanRuleText],
      ['rule-lite.md', cavemanLiteText],
      ['rule-megacave-lite.md', cavemanMegacaveLiteText],
      ['rule-megacave-ultra.md', cavemanMegacaveUltraText],
      ['rule-ultra.md', cavemanUltraText],
      ['rule-megacave.md', cavemanMegacaveText],
    ];
    const missingRules = cavemanRules.filter(([, text]) => text === null).map(([name]) => name);
    // The body carries no version, so the release it came from is the number: the pinned one, or the one a pull recorded.
    const cavemanRelease = (readState().cavemanUpstream?.tag ?? CAVEMAN_PIN).replace(/^v/, '');
    check(
      'Caveman rule',
      missingRules.length === 0,
      missingRules.length ? `missing: ${missingRules.join(', ')}` : [cavemanRelease, ruleAge].filter(Boolean).join(' '),
    );
    for (const [name, text] of cavemanRules) {
      if (text === null) continue;
      const problem = ruleBodyProblem(text);
      if (problem) warnLine(`Caveman ${name}`, `unusable body (${problem}) — run: tersio install`);
    }
    // pstack is opt-in, so a missing or unusable body costs only the sessions that asked for it.
    check('pstack rule', pstackRuleText !== null, pstackRuleText === null ? 'missing — run: tersio install' : '');
    if (pstackRuleText !== null) {
      const problem = ruleBodyProblem(pstackRuleText);
      if (problem) warnLine('pstack rule.md', `unusable body (${problem}) — run: tersio install`);
    }
    // The index routes to files, so a tree with the rule but no leaves serves a mode that cannot apply.
    const pstackOnDisk: Record<string, true> = {};
    TREE_PSTACK_FILES.forEach((rel: string, i: number) => {
      if (pstackTreeFiles[i] !== null) pstackOnDisk[rel] = true;
    });
    const pstackMissing = TREE_PSTACK_FILES.filter((rel: string) => !pstackOnDisk[rel]).map((rel: string) =>
      rel.replace(/^pstack\//, ''),
    );
    if (pstackMissing.length > 0) {
      warnLine(
        'pstack tree',
        `missing ${pstackMissing.length} file${pstackMissing.length === 1 ? '' : 's'}: ${pstackMissing.slice(0, 6).join(', ')}${pstackMissing.length > 6 ? ` +${pstackMissing.length - 6} more` : ''} — run: tersio install`,
      );
    }
  }
  // A verbatim sentence read out of omp's own prompt, so a re-worded release stops Caveman reaching subagents.
  const subagentGap = await subagentGapProbe;
  if (subagentGap) warnLine('Caveman subagent marker', subagentGap);
  const rtkAge = rtkMtime ? `(updated ${relTime(Date.now() - rtkMtime.mtimeMs)} · ${absDate(rtkMtime.mtimeMs)})` : '';
  check(
    'RTK binary',
    rtkBin !== null,
    rtkMtime === null ? 'not found in PATH' : [rtkVersion, rtkAge].filter(Boolean).join(' '),
  );
  // rtk_run needs a host exec API, which doctor cannot assume.
  if (rtkBin === null) reportUnused('RTK exec', '· install Tersio to place rtk in ~/.bun/bin');
  else if (!hosts.some((host) => host.installed && (host.id === 'omp' || host.id === 'opencode')))
    warnLine('RTK exec', 'no installed host exposes an exec API — rtk_run is unavailable; call rtk from bash instead');
  if (rtkMtime !== null && !rtkVersion) warnLine('RTK version', 'unavailable — binary may not be executable');
  // Present and runnable is not the same as current. A plain row, not a warning: rtk updates itself, so `--fix` cannot repair it.
  const rtkUrl = process.env.TERSIO_RTK_URL || RTK_RELEASE_API;
  const rtkGap = await latestGap(rtkUrl, normalizeRtkVersion(rtkVersion ?? undefined), 'tag_name');
  if (rtkGap) console.log(`  —  RTK version: ${rtkGap} · update it with rtk's own installer`);
  // Tersio's rtk hook and the legacy installer hook both rewrite bash for omp.
  const legacyRtk = duplicateRtkHook(ompDir, readRtkDefault('omp'));
  if (legacyRtk !== null)
    warnLine(
      'rtk-duplicate-hook',
      `${legacyRtk}: Tersio's rtk hook already rewrites bash — run: tersio doctor --fix rtk (or remove the file)`,
      true,
    );
  // Tokenfold is the user's own opt-in install; its binary and compression are checked here.
  const tokenfoldVersion = tokenfoldVersionRaw?.match(/version\s+(\S+)/)?.[1] ?? tokenfoldVersionRaw ?? '';
  if (tokenfoldBin !== null) {
    check('Tokenfold binary', true, tokenfoldVersion);
    // No fixer changes a compression result: a failure here is manual, not repairable.
    const effect = await tokenfoldEffect(tokenfoldProxyUrl());
    if (effect.kind === 'skip') console.log(`  —  tokenfold-effect: skipped: ${effect.reason}`);
    else check('tokenfold-effect', effect.kind === 'ok', effect.detail, true);
  } else console.log('  —  Tokenfold: not installed · optional: pip install "tokenfold-ai[all]", then /tokenfold on');
  // Who compresses a litellm model. Native models are never part of this decision.
  const litellmPolicy = effectiveLitellmCompression();
  // The probe phase already read config.yml, and it guards the profile the same way.
  // A missing config.yml is not an unreadable one: nothing is configured, so no role is unknown.
  // A missing config.yml is not an unreadable one: only the second makes every role unknown.
  const ompConfigFile = ompDir ? path.join(ompDir, 'config.yml') : null;
  const configUnreadable = ompConfigFile !== null && configText === null && existsSync(ompConfigFile);
  const litellmRoles = configText === null ? (configUnreadable ? null : []) : litellmRoleIds(configText);
  // A machine that never touched the feature gets no row: doctor's silence is its "nothing to see".
  const litellmUsed = litellmPolicy !== 'local' || litellmRoles === null || litellmRoles.length > 0;
  if (litellmUsed)
    check(
      'LiteLLM compression',
      true,
      `policy ${litellmPolicy} · litellm roles: ${
        litellmRoles === null
          ? 'unknown (no readable scalar role)'
          : litellmRoles.length
            ? litellmRoles.join(', ')
            : 'none'
      }`,
    );
  // A policy this file cannot verify is the state a boolean would hide.
  if (litellmPolicy === 'gateway' && litellmRoles === null)
    warnLine(
      'LiteLLM compression',
      configUnreadable
        ? `policy gateway, but ${ompConfigFile} could not be read, so the roles this policy owns are unknown`
        : 'policy gateway, but no litellm role could be read from config.yml, so this policy may own nothing',
    );
  // Only a configured gateway has keys to check and processes to report; an absent config keeps the rows quiet.
  const gatewaySettings = litellmGatewaySettings();
  const gatewayConfigured = existsSync(gatewaySettings.configFile);
  if (gatewayConfigured) {
    const gatewayText = (await readTextIfExists(gatewaySettings.configFile)) ?? '';
    const configProblems = validateGatewayConfig(gatewayText, gatewaySettings.compressorPort);
    if (configProblems.length > 0) warnLine('LiteLLM config', configProblems.join('; '));
  }
  // An enabled gateway is reported even without a config file: that state cannot start, and the
  // missing file is the diagnosis. Nothing was enabled, so there is nothing to report.
  if (gatewaySettings.enabled || gatewayConfigured) {
    const stack = await gatewayStatus();
    const stackUp = stack.gatewayUp && stack.compressorUp;
    const stackState = `${stack.gatewayUp ? 'up' : 'down'} proxy / ${stack.compressorUp ? 'up' : 'down'} compressor`;
    if (gatewaySettings.enabled) {
      if (!gatewayConfigured) {
        check(
          'LiteLLM gateway',
          false,
          `enabled, but the config is missing at ${gatewaySettings.configFile} — run: tersio litellm init`,
        );
      } else if (stackUp) {
        check('LiteLLM gateway', true, stackState);
      } else if (litellmPolicy !== 'gateway') {
        // `start` refuses under this policy, so the fix that cannot work is not the one to print;
        // a leftover process still needs its stop first, whatever the policy says.
        const leftover = stack.gatewayUp || stack.compressorUp ? 'tersio litellm stop, then ' : '';
        check(
          'LiteLLM gateway',
          false,
          `${stackState} — enabled, but the ${litellmPolicy} policy refuses start: ${leftover}tersio litellm disable, or tersio litellm policy gateway then start`,
        );
      } else {
        // `start` refuses a half-up stack until the leftover process is gone, so name that first.
        check(
          'LiteLLM gateway',
          false,
          `${stackState} — stop it, then start: tersio litellm stop && tersio litellm start`,
        );
      }
    } else if (!stack.gatewayUp && !stack.compressorUp) {
      // Only both down is "nothing listening": one answering half is a partial stack, reported below.
      // Under the gateway policy this is not optional: nothing answers, so those models fail.
      if (litellmGatewayWanted())
        warnLine(
          'LiteLLM gateway',
          `stopped, nothing listening (${stackState}) while the policy is gateway — litellm models fail closed; run: tersio litellm enable`,
          true,
        );
      else
        console.log(
          `  —  LiteLLM gateway: stopped, nothing listening (${stackState}) · optional: tersio litellm enable`,
        );
    } else {
      // A stack answering while disabled was started by hand; the flag is what disagrees.
      console.log(
        `  —  LiteLLM gateway: disabled, but something answers (${stackState}) · tersio litellm enable, or stop it`,
      );
    }
  }
  // CodeGraph is on by default, so a missing bundle is a warning: the index it builds is the feature.
  const codegraphVersion = installedCodegraphVersion();
  const graphOn = CODEGRAPH_HOSTS.some((name) => readCodegraphDefault(name) === 'on');
  if (!graphOn) reportUnused('CodeGraph', '· off in session defaults; enable with: tersio modes codegraph on');
  else if (codegraphVersion !== null) {
    check('CodeGraph bundle', true, `${codegraphVersion} · sync ${readCodegraphSync()}`);
    const codegraphGap = await latestGap(CODEGRAPH_NPM_LATEST, codegraphVersion, 'version');
    if (codegraphGap) warnLine('CodeGraph version', `${codegraphGap} — run: tersio update`);
  } else warnLine('CodeGraph bundle', 'not found · install it with: tersio update');
  // The index belongs to one repository, so the row reports the one the working directory is in.
  const graphRoot = findRepoRoot(process.cwd());
  if (graphOn) {
    const cwdIndex = path.join(graphRoot ?? process.cwd(), '.codegraph');
    if (existsSync(cwdIndex)) check('CodeGraph index', true, cwdIndex);
    else if (graphRoot !== null)
      warnLine('CodeGraph index', 'not built for this repository · run: tersio codegraph init');
    else console.log('  —  CodeGraph index: no git repository in the working directory');
  }
  const ponytailAge = ponytailMtime
    ? `(updated ${relTime(Date.now() - ponytailMtime.mtimeMs)} · ${absDate(ponytailMtime.mtimeMs)})`
    : '';
  if (ompDir) check('Ponytail', ponytailPkgText !== null, [PONYTAIL_VERSION, ponytailAge].filter(Boolean).join(' '));
  if (ompLink) check('OMP plugin link', true, `linked to ${ompLink} — per-host file checks skip omp`);
  if (ponytailStale.length > 0) {
    warnLine(
      'Ponytail per-host bodies',
      `stale in ${ponytailStale.length} file${ponytailStale.length === 1 ? '' : 's'}: ${ponytailStale.slice(0, 6).join(', ')}` +
        `${ponytailStale.length > 6 ? ` +${ponytailStale.length - 6} more` : ''} — run: tersio install --host <host>`,
    );
  }

  // A count of pairs compared cannot show a file that is absent from disk and absent from the declaration, so assert every declared file landed.
  const unwritten = await unwrittenTreeFiles();
  // A missing check is an issue; a drifting or stale tree is a warning in its own category.
  if (unwritten.length > 0) {
    section('Issues');
    check(
      'Add-on tree content',
      false,
      `${unwritten.length} declared file${unwritten.length === 1 ? '' : 's'} not written for a host reading as installed: ${unwritten.slice(0, 6).join(', ')}${unwritten.length > 6 ? ` +${unwritten.length - 6} more` : ''} — run: tersio doctor --fix extensions`,
    );
  }
  // A tree on an older body serves until its install step runs; debris needs the sweeper instead.
  if (treeStale.length > 0) {
    warnLine(
      'Per-host add-on files',
      `stale in ${treeStale.length} file${treeStale.length === 1 ? '' : 's'}: ${treeStale.slice(0, 6).join(', ')}` +
        `${treeStale.length > 6 ? ` +${treeStale.length - 6} more` : ''} — ${cavemanBodyHint()}`,
    );
  }
  if (treeMissing.length > 0) {
    warnLine(
      'Per-host add-on files',
      `never installed in ${treeMissing.length} file${treeMissing.length === 1 ? '' : 's'}: ${treeMissing.join(', ')}` +
        ` — run: tersio install --host <host>`,
    );
  }
  if (treeOrphan.length > 0) {
    warnLine(
      'Per-host add-on files',
      `orphaned in ${treeOrphan.length} file${treeOrphan.length === 1 ? '' : 's'}: ${treeOrphan.join(', ')}` +
        ` — run: tersio doctor --fix extensions`,
    );
  }

  flushWarnings();

  const total = tally.ok + tally.missing + tally.warn;
  console.log(`\n  Summary: ${total} checks — ✅ ${tally.ok} ok, ⚠️ ${tally.warn} warn, ❌ ${tally.missing} missing`);

  const scoped = !recheck && fix ? fixScope() : null;
  const repairable = tally.missing + tally.warn - manualRows;
  if (!recheck && (scoped !== null || (repairable > 0 && (fix || dryRun)))) {
    await runDoctorFix(tally, scoped);
  } else if (!recheck && repairable > 0) {
    console.log('\n  Run `tersio doctor --fix` to repair the issues above.');
  }
  return tally;
}

function fixScope(): FixTarget | null {
  const eq = args.find((a) => a.startsWith('--fix='));
  if (eq !== undefined) {
    const raw = eq.slice('--fix='.length).trim().toLowerCase();
    if (raw === '') return null;
    return checkFixScope(raw);
  }
  const i = args.indexOf('--fix');
  if (i === -1) return null;
  const next = args[i + 1];
  if (next === undefined || next.startsWith('-')) return null;
  return checkFixScope(next.trim().toLowerCase());
}

function checkFixScope(raw: string): FixTarget {
  const valid: FixTarget[] = ['extensions', 'registrations', 'rtk', 'ponytail', 'cli', 'service', 'tokenfold', 'mcp'];
  if (!valid.includes(raw as FixTarget)) {
    console.error(`[fail] Invalid --fix scope: ${raw}. Valid: ${valid.join(', ')}`);
    process.exit(1);
  }
  return raw as FixTarget;
}

/** omp's binary on PATH, or null, resolved against omp's own name the way `resolveRtkBinary` walks for rtk. */
function ompBinary(): string | null {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, OMP_BIN);
    if (existsSync(candidate)) return candidate;
  }
  const managed = path.join(BUN_BIN_DIR, OMP_BIN);
  return existsSync(managed) ? managed : null;
}

/** `<local> installed, <latest> is the latest` when the feed answers, else null: silence means "no row", not "stale". */
async function latestGap(url: string, local: string, key: 'version' | 'tag_name'): Promise<string | null> {
  if (!local) return null;
  try {
    // Advisory, with a short budget; `TERSIO_RTK_URL` points this at a stub.
    const res = await fetch(url, { signal: AbortSignal.timeout(2500), headers: { accept: 'application/json' } });
    const remote = normalizeRtkVersion(((await res.json()) as Record<string, string | undefined>)[key]);
    return remote && remote !== local ? `${local} installed, ${remote} is the latest` : null;
  } catch {
    return null;
  }
}

/** Add-on files under a host's tree, repo-relative, empty when absent: `node_modules` is skipped as a hoisted dep. */
function hostTreeFiles(base: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.DS_Store') continue;
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), child);
      else out.push(child);
    }
  };
  walk(base, '');
  return out;
}

/** Whether omp's strings still carry Caveman's marker sentence: null = no gap, string = warning; pi unchecked. */
async function subagentMarkerStatus(ompBin: string | null): Promise<string | null> {
  if (!ompBin) return null;
  try {
    const shim = shimCommand(ompBin, ['--version']);
    const versionText = execFileSync(shim.cmd, shim.args, {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (versionText.includes(OMP_SUBAGENT_MARKER)) return null;
  } catch {
    // A binary that will not run is the version row's problem, not this one's.
    return null;
  }
  if (!(await fileContains(ompBin, OMP_SUBAGENT_MARKER))) {
    return `not found in ${path.basename(ompBin)} — Caveman will not reach subagents until OMP_SUBAGENT_MARKER in extensions/shared/session-state.ts is updated`;
  }
  return null;
}

async function runDoctorFix(tally: DoctorSummary, scoped: FixTarget | null): Promise<void> {
  const problems: string[] = [];
  if (tally.missing > 0) problems.push(`${tally.missing} missing`);
  if (tally.warn > 0) problems.push(`${tally.warn} warn`);
  let targets: FixRequest[];
  if (scoped) {
    targets = [scoped];
  } else {
    targets = ['all'];
  }
  // A dry run still reaches the repairs: each write is guarded, so the flag only skips prompts a preview cannot ask.
  if (dryRun) {
    console.log(
      `\n  [dry-run] would repair ${problems.join(' + ') || 'nothing'} (extensions, stale config.yml entries, rtk wiring, ponytail refresh, CLI update, opencode service)`,
    );
    const { runDoctorRepairs } = await import('./doctor-fix.ts');
    await runDoctorRepairs(targets);
    return;
  }
  if (scoped && !yes) {
    const go = await askInteractiveConfirm(`Repair "${scoped}" now?`);
    if (go.status !== 'confirmed' || !go.value) {
      process.exitCode = 130;
      return;
    }
  } else if (!scoped && !yes) {
    const picked = await askInteractiveChoice(
      'Doctor — what should I repair?',
      [
        { value: 'all', label: 'Fix everything', hint: `${tally.missing + tally.warn} rows` },
        { value: 'extensions', label: 'Missing extension files', hint: 'copy sources from this CLI' },
        {
          value: 'registrations',
          label: 'config.yml registrations',
          hint: 'remove stale entries; keep manifest-owned extensions out',
        },
        { value: 'rtk', label: 'RTK wiring', hint: 're-bind the installed rtk with rtk init' },
        { value: 'ponytail', label: 'Ponytail package', hint: 'bundled reinstall via tersio dep' },
        { value: 'cli', label: 'CLI update', hint: 'latest tersio + delegated refresh' },
        {
          value: 'tokenfold',
          label: 'Tokenfold proxy',
          hint: 'reuse a healthy proxy or start one without stopping existing proxies',
        },
        { value: 'mcp', label: 'MCP entry path', hint: 'point an existing Tersio MCP entry at this CLI' },
        { value: 'service', label: 'OpenCode service', hint: 'stop an orphaned serve process, then start it' },
      ],
      'all',
    );
    if (picked.status !== 'selected') {
      process.exitCode = 130;
      return;
    }
    if (picked.value === 'all') targets = ['all'];
    else {
      const go = await askInteractiveConfirm(`Repair "${picked.value}" now?`);
      if (go.status !== 'confirmed' || !go.value) {
        process.exitCode = 130;
        return;
      }
      targets = [picked.value as FixTarget];
    }
  }
  const { runDoctorRepairs } = await import('./doctor-fix.ts');
  const failed = await runDoctorRepairs(targets);
  if (failed.length > 0) {
    console.log(
      `\n  Doctor --fix: ${failed.length} repair(s) failed (${failed.join(', ')}) — rerun or see [fail] lines above.`,
    );
    process.exitCode = 1;
    return;
  }
  if (targets.includes('cli')) {
    console.log('\n  Doctor --fix: CLI refresh delegated — rerun `tersio doctor` after it lands.');
    return;
  }
  console.log('\n  Doctor --fix: repairs done — rechecking.');
  const again = await runDoctor(true);
  if (again.missing + again.warn === 0) console.log('  Doctor --fix: all checks pass. Restart your agent.');
  else console.log(`  Doctor --fix: still ${again.missing} missing + ${again.warn} warn — rerun or repair manually.`);
}

/** How far omp's transcript index lags the transcripts on disk, or null when behind or unreadable. */
function statsIndexLag(): string | null {
  const statsDb = statsDbPath();
  if (!existsSync(statsDb)) return null;
  try {
    // Same WAL-safe reader as the aggregate, so this probe creates no side files beside a database omp has open.
    const rows = sqliteScript(statsDb, 'SELECT session_file, offset FROM file_offsets;\n')
      .split('\n')
      .filter((line: string) => line.includes('\t'))
      .map((line: string) => line.split('\t'));
    if (rows.length === 0) return null;
    // A page shows the gap behind the freshest transcript, so the newest file sets the number, not the sum.
    let worstBytes = 0;
    let freshest = '';
    for (const [file, offsetText] of rows) {
      let size: number;
      try {
        size = statSync(file).size;
      } catch {
        continue; // a rotated or deleted transcript is not a lag
      }
      const behind = size - Number(offsetText);
      if (behind > worstBytes) {
        worstBytes = behind;
        freshest = file;
      }
    }
    if (worstBytes < 4096) return null;
    const when = relTime(Date.now() - statSync(statsDb).mtimeMs);
    return `${shortBytes(worstBytes)} of ${path.basename(freshest)} unread, last written ${when === 'just now' ? 'moments ago' : when} — run: omp stats`;
  } catch {
    return null; // no SQLite engine, or an unreadable index: nothing to report
  }
}

function section(name: string): void {
  console.log(`\n${name}`);
}
export { duplicateRtkHook, tokenfoldEffect, runDoctor };
