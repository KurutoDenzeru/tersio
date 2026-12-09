// Upstream caveman-mcp codemode sidecar: one persistent stdio child speaks
// MCP JSON-RPC; `caveman.trim` inside QuickJS runs the real trim-2 (both
// forests, pooling) and archives originals in the upstream CCR store.
// The binary downloads once into the tersio cache from the signed
// bin-v<version> release. Every failure path returns null so callers keep
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { httpsDownload, tersioHome } from './utils.ts';

/** Kept in step with CAVEMAN_PIN in cli/upstream.ts by hand. */
export const TRIM2_PIN = 'v5.1.0';

const RELEASE_BASE = 'https://github.com/JuliusBrussee/caveman/releases/download';
const CALL_TIMEOUT_MS = 35_000;

function platformKey(): string | null {
  const os =
    process.platform === 'darwin'
      ? 'darwin'
      : process.platform === 'linux'
        ? 'linux'
        : process.platform === 'win32'
          ? 'win32'
          : null;
  const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'amd64' : null;
  return os && arch ? `${os}_${arch}` : null;
}

function cacheDir(): string {
  return path.join(tersioHome(), 'trim2');
}

function cachedBinary(): string {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  return path.join(cacheDir(), `caveman-mcp-${TRIM2_PIN}-${platformKey() ?? 'unknown'}${suffix}`);
}

function hasExpectedMagic(file: string): boolean {
  try {
    const head = readFileSync(file).subarray(0, 4);
    if (process.platform === 'win32') return head[0] === 0x4d && head[1] === 0x5a;
    if (process.platform === 'linux')
      return head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46;
    // Mach-O: 32/64-bit, either endianness, plus fat binaries.
    const magic = head.readUInt32BE(0);
    return [0xfeedface, 0xfeedfacf, 0xcffaedfe, 0xcafebabe].includes(magic);
  } catch {
    return false;
  }
}

let downloadPromise: Promise<string | null> | null = null;

/** The caveman-mcp binary path: env override, cache, or a fresh download. */
export function ensureTrim2Binary(): Promise<string | null> {
  const override = process.env.TERSIO_CAVEMAN_MCP;
  if (override && existsSync(override)) return Promise.resolve(override);
  const cached = cachedBinary();
  if (existsSync(cached)) {
    try {
      chmodSync(cached, 0o755);
    } catch {
      // Read-only cache: spawn will surface the failure and callers fail open.
    }
    return Promise.resolve(cached);
  }
  if (downloadPromise) return downloadPromise;
  downloadPromise = (async (): Promise<string | null> => {
    const key = platformKey();
    if (!key) return null;
    try {
      mkdirSync(cacheDir(), { recursive: true });
      const asset = `caveman-mcp_${key}`;
      const url = `${RELEASE_BASE}/bin-${TRIM2_PIN}/${asset}`;
      const tmp = `${cached}.tmp`;
      await httpsDownload(url, tmp);
      if (!hasExpectedMagic(tmp)) {
        rmSync(tmp, { force: true });
        return null;
      }
      renameSync(tmp, cached);
      chmodSync(cached, 0o755);
      return cached;
    } catch {
      return null;
    } finally {
      downloadPromise = null;
    }
  })();
  return downloadPromise;
}

function emptyConfigPath(): string {
  const file = path.join(cacheDir(), 'empty-mcp.json');
  if (!existsSync(file)) {
    mkdirSync(cacheDir(), { recursive: true });
    writeFileSync(file, '{"mcpServers":{}}\n', 'utf8');
  }
  return file;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

class CodemodeClient {
  private proc: ChildProcess | null = null;
  private buffer = '';
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  private readyPromise: Promise<void> | null = null;

  private start(binary: string): void {
    const args = ['codemode', '--config', emptyConfigPath()];
    // Windows refuses direct spawns of .bat/.cmd (CVE-2024-27980); route those through cmd.exe.
    const isBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary);
    const proc = isBatch
      ? spawn(binary, args, { stdio: ['pipe', 'pipe', 'pipe'], shell: true })
      : spawn(binary, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;
    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', (chunk: string) => {
      this.buffer += chunk;
      let nl = this.buffer.indexOf('\n');
      while (nl >= 0) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (line) this.dispatch(line);
        nl = this.buffer.indexOf('\n');
      }
    });
    proc.stderr?.on('data', () => {});
    const fail = (error: Error): void => {
      if (this.proc === proc) this.proc = null;
      this.readyPromise = null;
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
    };
    proc.on('error', fail);
    proc.on('exit', () => fail(new Error('caveman-mcp codemode exited')));
  }

  private dispatch(line: string): void {
    let msg: { id?: number; result?: unknown; error?: { message?: string } };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      return;
    }
    if (typeof msg.id !== 'number') return;
    const pending = this.pending.get(msg.id);
    if (!pending) return;
    this.pending.delete(msg.id);
    if (msg.error) pending.reject(new Error(msg.error.message ?? 'codemode error'));
    else pending.resolve(msg.result);
  }

  private send(method: string, params?: unknown): Promise<unknown> {
    const proc = this.proc;
    if (!proc?.stdin?.writable) return Promise.reject(new Error('codemode not running'));
    const id = this.nextId++;
    const line = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const timer = setTimeout(() => {
      this.pending.delete(id);
      reject(new Error('codemode call timed out'));
    }, CALL_TIMEOUT_MS);
    this.pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    proc.stdin.write(line);
    return promise;
  }

  private notify(method: string): void {
    this.proc?.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  }

  async ready(binary: string): Promise<void> {
    if (this.proc) return;
    if (!this.readyPromise) {
      this.readyPromise = (async () => {
        this.start(binary);
        await this.send('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'tersio', version: '0' },
        });
        this.notify('notifications/initialized');
      })();
    }
    await this.readyPromise;
  }

  async callTool(binary: string, name: string, args: Record<string, unknown>): Promise<unknown> {
    await this.ready(binary);
    return this.send('tools/call', { name, arguments: args });
  }
}

const client = new CodemodeClient();

function toolText(result: unknown): string | null {
  if (!result || typeof result !== 'object') return null;
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content) || content.length === 0) return null;
  const first: unknown = content[0];
  if (!first || typeof first !== 'object' || !('text' in first)) return null;
  return typeof first.text === 'string' ? first.text : null;
}

export interface TrimResult {
  text: string;
  handle: string | null;
}

/** Trim one tool result with upstream trim-2; null on any failure. */
export async function trimToolOutput(text: string, query: string): Promise<TrimResult | null> {
  try {
    const binary = await ensureTrim2Binary();
    if (!binary) return null;
    const code = `return caveman.trim(${JSON.stringify(text)}, ${JSON.stringify(query)}, "smart_max")`;
    const result = await client.callTool(binary, 'codemode_execute', {
      code,
      max_output_chars: text.length + 65536,
      timeout_ms: 30_000,
    });
    const raw = toolText(result);
    if (raw === null) return null;
    if ((result as { isError?: unknown }).isError === true) return null;
    let envelope: { result?: unknown; ccr_handles?: Record<string, string> };
    try {
      envelope = JSON.parse(raw) as typeof envelope;
    } catch {
      return null;
    }
    if (typeof envelope.result !== 'string') return null;
    const handles = envelope.ccr_handles ?? {};
    const handle = handles.trim_1 ?? Object.values(handles)[0] ?? null;
    return { text: envelope.result, handle };
  } catch {
    return null;
  }
}

/** Recover an original archived by the upstream CCR store. */
export async function retrieveTrimmed(handle: string): Promise<string | null> {
  try {
    const binary = await ensureTrim2Binary();
    if (!binary) return null;
    const result = await client.callTool(binary, 'caveman_retrieve', { recovery_handle: handle });
    if ((result as { isError?: unknown }).isError === true) return null;
    return toolText(result);
  } catch {
    return null;
  }
}
