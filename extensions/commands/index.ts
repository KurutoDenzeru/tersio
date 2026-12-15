// Root command plus mode switches; sibling mirrors sync with no reload.
import {reconcileSharedComboEntries, sessionEntries} from '../shared/session-state.ts';
import {announceStatus, bindStatusHost} from '../shared/status.ts';
import {hostIdOf, setExtensionLabel} from '../shared/host.ts';
import {readStatusVisible, saveStatusVisible} from '../shared/plugin-settings.ts';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {appendUsage} from '../shared/usage-ledger.ts';
import {runAddonUpdate} from '../shared/updater.ts';
import {findPackageRoot, openCommand} from '../shared/utils.ts';
import {enabledTersioMcpEntry} from '../shared/mcp-config.ts';
import type {ExtensionApi, ExtensionCtx} from '../shared/types.ts';

const HELP = [
  '/tersio status [on|off|toggle] — show state; on/off/toggle sets the footer line and saves it as default',
  '/tersio update <ponytail|rtk|caveman|all> [--dry-run]',
  '/tersio dashboard — open the Dashboard',
  '/tersio help — this table',
  'mode switches: /caveman /rtk /combo (tersio) + /ponytail (upstream) + /headroom',
].join('\n');

async function openScorecard(pi: ExtensionApi, ctx?: ExtensionCtx, offline = false): Promise<void> {
  try {
    const run = await pi.exec?.('tersio', ['upstream', '--json', ...(offline ? ['--offline'] : [])], { cwd: ctx?.cwd });
    if (!run) throw new Error('this host cannot run tersio');
    const card = JSON.parse(run.stdout) as {
      accuracy?: number;
      drift?: number;
      sources?: Array<{ source: string; matched: number; tracked: number; drift: number; added: number }>;
      hosts?: Array<{
        host: string;
        installed: boolean;
        matched: number;
        files: number;
        stale: number;
        missing: number;
      }>;
    };
    const lines = [`tersio upstream: ${card.accuracy ?? '?'}% accurate · ${card.drift ?? 0} upstream file(s) drifted`];
    for (const s of card.sources ?? [])
      lines.push(
        `${s.source}: ${s.matched}/${s.tracked} match · drift ${s.drift}${s.added ? ` · +${s.added} new` : ''}`,
      );
    for (const h of card.hosts ?? []) {
      if (h.installed)
        lines.push(
          `${h.host}: ${h.matched}/${h.files} files${h.stale || h.missing ? ` · ${h.stale} stale, ${h.missing} missing` : ''}`,
        );
    }
    ctx?.ui?.notify?.(
      lines.join('\n'),
      card.hosts?.some((h) => h.installed && (h.stale > 0 || h.missing > 0)) ? 'warning' : 'info',
    );
  } catch (e) {
    ctx?.ui?.notify?.(
      `tersio upstream: could not read the scorecard (${(e as Error).message}). Run 'tersio upstream' in a shell.`,
      'warning',
    );
  }
}

async function openDashboard(pi: ExtensionApi, ctx?: ExtensionCtx): Promise<void> {
  const file = path.join(os.tmpdir(), `tersio-dashboard-${Date.now()}.html`);
  try {
    const exported = await pi.exec?.('tersio', ['dashboard', '--export', file], { cwd: ctx?.cwd });
    if (!exported || exported.code !== 0) throw new Error((exported?.stderr || 'export failed').trim());
    const [openCmd, openArgs] = openCommand(file);
    await pi.exec?.(openCmd, openArgs, { cwd: ctx?.cwd });
    ctx?.ui?.notify?.(`tersio dashboard: opened in your browser.`, 'info');
  } catch (e) {
    ctx?.ui?.notify?.(
      `tersio dashboard: could not open (${(e as Error).message}). Run 'tersio dashboard --open' in a shell.`,
      'warning',
    );
  }
}

let dashboardStarted = false;

/** The user opted in by wiring `mcp --dashboard`; `--open` separately opts into opening a tab. */
function dashboardOptIn(): {
  dashboard: boolean;
  open: boolean;
  port: number;
  launcher?: { command: string; args: string[] };
} {
  const entry = enabledTersioMcpEntry('omp');
  const args = Array.isArray(entry?.args) ? entry.args : [];
  const at = args.indexOf('--port');
  const port =
    at >= 0 && typeof args[at + 1] === 'string'
      ? Number.parseInt(args[at + 1], 10) || 0
      : Number(process.env.TERSIO_DASHBOARD_PORT) || 3456;
  const mcpAt = args.indexOf('mcp');
  const prefix = mcpAt < 0 ? [] : args.slice(0, mcpAt);
  const launcher =
    typeof entry?.command === 'string' && mcpAt >= 0 && prefix.every((arg): arg is string => typeof arg === 'string')
      ? { command: entry.command, args: prefix }
      : undefined;
  return { dashboard: mcpAt >= 0 && args.includes('--dashboard'), open: args.includes('--open'), port, launcher };
}

function openDashboardTab(url: string): void {
  const [cmd, argv] = openCommand(url);
  const child = spawn(cmd, argv, { detached: true, stdio: 'ignore' });
  child.once('error', () => {
    dashboardStarted = false;
  });
  child.unref();
}

async function startDashboard(
  open: boolean,
  port: number,
  launcher?: { command: string; args: string[] },
): Promise<void> {
  const url = `http://127.0.0.1:${port}/`;
  if (
    port > 0 &&
    (await fetch(`${url}api/build`, { signal: AbortSignal.timeout(500) })
      .then(
        async (res) => res.ok && ((await res.json()) as { service?: string }).service === 'tersio-dashboard',
        () => false,
      )
      .catch(() => false))
  ) {
    if (open) openDashboardTab(url);
    return;
  }
  // Reuse the configured MCP launcher; fall back to the source entry or CLI on PATH.
  const flags = ['dashboard', '--port', String(port), ...(open ? ['--open'] : [])];
  const source = path.join(findPackageRoot(path.dirname(fileURLToPath(import.meta.url))), 'tersio.ts');
  const [cmd, argv]: [string, string[]] = launcher
    ? [launcher.command, [...launcher.args, ...flags]]
    : existsSync(source)
      ? ['bun', [source, ...flags]]
      : ['tersio', flags];
  const child = spawn(cmd, [...argv], { detached: true, stdio: 'ignore' });
  child.once('error', () => {
    dashboardStarted = false;
  });
  child.unref();
}

export default function tersioCommandsExtension(pi: ExtensionApi): void {
  setExtensionLabel(pi, 'Tersio unified root command');

  pi.registerCommand?.('tersio', {
    description: 'Tersio root: status|update|dashboard|help',
    handler: async (args, ctx) => {
      const parts = String(args || '')
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
      const [sub] = [parts[0]];
      appendUsage('command', `/tersio ${parts.join(' ')}`.trim());

      if (!sub || sub === 'status') {
        const arg = parts[1];
        if (arg === 'on' || arg === 'off' || arg === 'toggle') {
          const host = hostIdOf(pi);
          const next = arg === 'toggle' ? !readStatusVisible(host) : arg === 'on';
          if (!saveStatusVisible(host, next)) {
            ctx?.ui?.notify?.('Could not save the status setting.', 'warning');
            return;
          }
          bindStatusHost(host);
          announceStatus(ctx);
          ctx?.ui?.notify?.(`Status line ${next ? 'shown' : 'hidden'} (saved as default for ${host}).`, 'info');
          return;
        }
        if (ctx?.hasUI) reconcileSharedComboEntries(sessionEntries(ctx));
        announceStatus(ctx);
        return;
      }
      if (sub === 'help') {
        ctx?.ui?.notify?.(HELP, 'info');
        return;
      }
      if (sub === 'update') {
        const dryRun = parts.includes('--dry-run');
        const target = parts.filter((p) => p !== '--dry-run' && p !== 'update' && p !== 'tersio').join(' ');
        if (!target) {
          ctx?.ui?.notify?.('Usage: /tersio update <ponytail|rtk|caveman|all> [--dry-run]', 'warning');
          return;
        }
        await runAddonUpdate(pi, ctx, target, dryRun);
        return;
      }
      if (sub === 'dashboard') {
        await openDashboard(pi, ctx);
        return;
      }
      if (sub === 'upstream') {
        await openScorecard(pi, ctx, parts.includes('--offline'));
        return;
      }
      // Removed mode switches redirect to their own commands, so there is one spelling: /caveman, /rtk, /combo, /ponytail, /headroom.
      if (sub === 'caveman' || sub === 'rtk' || sub === 'combo' || sub === 'ponytail' || sub === 'headroom') {
        ctx?.ui?.notify?.(`Use /${sub} instead — /tersio no longer duplicates mode switches.\n${HELP}`, 'warning');
        return;
      }
      ctx?.ui?.notify?.(`Unknown subcommand: ${sub}.\n${HELP}`, 'warning');
    },
  });

  // OMP mounts MCP servers lazily; start the opted-in dashboard with the session instead of the first turn.
  pi.on?.('session_start', (_event, ctx) => {
    if (dashboardStarted || !ctx?.hasUI || hostIdOf(pi) !== 'omp') return;
    const optIn = dashboardOptIn();
    if (!optIn.dashboard) return;
    dashboardStarted = true;
    void startDashboard(optIn.open, optIn.port, optIn.launcher).catch(() => {
      dashboardStarted = false;
      /* the dashboard is optional and must not break a session */
    });
  });
}
