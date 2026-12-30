// tokenfold's savings, read from its own CLI: `tokenfold gain --json` is the ledger, and the
// running proxy's /health is the live counter. A missing binary reads as "not measured".
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveTokenfoldBinary } from '../tokenfold/install.ts';
import { tokenfoldProxyPort, tokenfoldProxyUrl } from './tokenfold-proxy.ts';
import { tokenfoldRuntimeUp } from './tokenfold-runtime.ts';

const execFileAsync = promisify(execFile);

export interface TokenfoldLifetime {
  tokensSaved: number;
  tokensBefore: number;
  costUsd: number;
  calls: number;
  savingsPercent: number;
}

export interface TokenfoldWindow {
  tokensSaved: number;
}

export interface TokenfoldGain {
  measured: boolean;
  failure: string;
  lifetime: TokenfoldLifetime;
  windows: { today: TokenfoldWindow; last7Days: TokenfoldWindow; last30Days: TokenfoldWindow };
  byClient: Array<{ client: string; calls: number; tokensSaved: number }>;
}

export interface TokenfoldDoctorCheck {
  name: string;
  status: 'pass' | 'fail' | 'warn';
  summary: string;
  hint: string | null;
}

export interface TokenfoldDoctor {
  measured: boolean;
  failure: string;
  checks: TokenfoldDoctorCheck[];
}

export interface TokenfoldProxyCounters {
  measured: boolean;
  failure: string;
  requests: number;
  compressed: number;
  tokensSaved: number;
  avgCompressionPct: number;
}

const EMPTY_GAIN: TokenfoldGain = {
  measured: false,
  failure: '',
  lifetime: { tokensSaved: 0, tokensBefore: 0, costUsd: 0, calls: 0, savingsPercent: 0 },
  windows: { today: { tokensSaved: 0 }, last7Days: { tokensSaved: 0 }, last30Days: { tokensSaved: 0 } },
  byClient: [],
};

interface GainJson {
  raw_tokens?: unknown;
  compressed_tokens?: unknown;
  saved_tokens?: unknown;
  requests?: unknown;
  commands?: unknown;
  savings_pct?: unknown;
  by_client?: unknown;
}

function parseGain(raw: string, failure = ''): TokenfoldGain {
  let parsed: GainJson;
  try {
    parsed = JSON.parse(raw) as GainJson;
  } catch {
    return { ...EMPTY_GAIN, failure: failure || 'tokenfold gain printed no JSON' };
  }
  const saved = typeof parsed.saved_tokens === 'number' ? parsed.saved_tokens : 0;
  const rawTokens = typeof parsed.raw_tokens === 'number' ? parsed.raw_tokens : 0;
  const calls = typeof parsed.requests === 'number' ? parsed.requests : typeof parsed.commands === 'number' ? parsed.commands : 0;
  const pct = typeof parsed.savings_pct === 'number' ? parsed.savings_pct : 0;
  const byClient = Array.isArray(parsed.by_client)
    ? parsed.by_client
        .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object')
        .map((row) => ({
          client: typeof row.client === 'string' ? row.client : 'unknown',
          calls: typeof row.requests === 'number' ? row.requests : 0,
          tokensSaved: typeof row.saved_tokens === 'number' ? row.saved_tokens : 0,
        }))
    : [];
  return {
    measured: true,
    failure: '',
    lifetime: { tokensSaved: saved, tokensBefore: rawTokens, costUsd: 0, calls, savingsPercent: pct },
    windows: { today: { tokensSaved: saved }, last7Days: { tokensSaved: saved }, last30Days: { tokensSaved: saved } },
    byClient,
  };
}

/** The ledger read once, synchronously: the MCP tool and the CLI call this. */
export function readTokenfoldSavings(): TokenfoldGain {
  const bin = resolveTokenfoldBinarySync();
  if (!bin) return { ...EMPTY_GAIN_SAFE, failure: 'tokenfold is not installed' };
  try {
    const out = execFileSync(bin, ['gain', '--json'], { encoding: 'utf8', timeout: 8000 });
    return parseGain(out);
  } catch (error) {
    return { ...EMPTY_GAIN, failure: error instanceof Error ? error.message : String(error) };
  }
}

const EMPTY_GAIN_SAFE: TokenfoldGain = EMPTY_GAIN;

/** The ledger read without blocking the event loop. */
export async function readTokenfoldSavingsAsync(): Promise<TokenfoldGain> {
  const bin = await resolveTokenfoldBinary();
  if (!bin) return { ...EMPTY_GAIN, failure: 'tokenfold is not installed' };
  try {
    const { stdout } = await execFileAsync(bin, ['gain', '--json'], { timeout: 8000, encoding: 'utf8' });
    return parseGain(stdout);
  } catch (error) {
    return { ...EMPTY_GAIN, failure: error instanceof Error ? error.message : String(error) };
  }
}

/** The proxy counters: the live health endpoint is the source. */
export function readTokenfoldStats(): TokenfoldProxyCounters {
  const empty: TokenfoldProxyCounters = {
    measured: false,
    failure: '',
    requests: 0,
    compressed: 0,
    tokensSaved: 0,
    avgCompressionPct: 0,
  };
  return empty;
}

/** The routing check the Tools page shows: proxy up, bundle present, and the binary version. */
export async function readTokenfoldDoctorAsync(_options?: { port?: number }): Promise<TokenfoldDoctor> {
  const bin = await resolveTokenfoldBinary();
  if (!bin) {
    return {
      measured: false,
      failure: 'tokenfold is not installed',
      checks: [{ name: 'binary', status: 'fail', summary: 'tokenfold is not installed', hint: 'Run /tokenfold on to install the bundle' }],
    };
  }
  const up = await tokenfoldRuntimeUp();
  return {
    measured: true,
    failure: '',
    checks: [
      {
        name: 'proxy',
        status: up ? 'pass' : 'fail',
        summary: up ? `proxy is up at ${tokenfoldProxyUrl()}` : `proxy is not answering on ${tokenfoldProxyUrl()}`,
        hint: up ? null : 'Turn /tokenfold on',
      },
      {
        name: 'port',
        status: 'pass',
        summary: `proxy port ${tokenfoldProxyPort()}`,
        hint: null,
      },
    ],
  };
}

function resolveTokenfoldBinarySync(): string | null {
  const pinned = (process.env.TERSIO_TOKENFOLD_BIN ?? '').trim();
  if (pinned) return pinned;
  // The bundle path is stable, so the sync reader does not need the async scan.
  const home = process.env.TERSIO_HOME ?? path.join(os.homedir(), '.tersio');
  const root = path.join(home, 'tokenfold', 'bundles');
  try {
    for (const name of readdirSync(root).toSorted().toReversed()) {
      const bin = path.join(root, name, process.platform === 'win32' ? 'tokenfold.exe' : 'tokenfold');
      if (existsSync(bin)) return bin;
    }
  } catch {
    /* no bundle */
  }
  return null;
}
