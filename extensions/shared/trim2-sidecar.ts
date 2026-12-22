// Upstream caveman-mcp codemode sidecar: one persistent stdio child speaks
// MCP JSON-RPC; `caveman.trim` inside QuickJS runs the real trim-2 (both
// forests, pooling) and archives originals in the upstream CCR store.
// The binary downloads once into the tersio cache from bin-v<version>; each
// platform's SHA-256 is pinned from GitHub release API metadata, not asset
// signatures. Every failure path returns null so callers keep their original
// output.
import {type ChildProcess, spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {
    chmodSync,
    createReadStream,
    existsSync,
    mkdirSync,
    mkdtempSync,
    renameSync,
    rmSync,
    writeFileSync
} from 'node:fs';
import path from 'node:path';

import {httpsDownload, tersioHome, withResolvers} from './utils.ts';

/** Kept in step with CAVEMAN_PIN in cli/upstream.ts by hand; update TRIM2_DIGESTS with the pin. */
export const TRIM2_PIN = 'v5.1.0';

// GitHub release asset digests: https://api.github.com/repos/JuliusBrussee/caveman/releases/tags/bin-v5.1.0
const TRIM2_DIGESTS: Record<string, Record<string, string>> = {
  'v5.1.0': {
    darwin_amd64: 'b4cdec68107d53ef74364785f7f871be407e98de182602feb2908cca65c86d39',
    darwin_arm64: 'c456e5e14b0ae85ff95b0721d05abfce2187f62d5d2473082db93bb07866b86b',
    linux_amd64: '281f753e9f1e05997306e3a2d3a89a7c598f740c7f25436658a6b7be04ed1fcd',
    linux_arm64: 'f9668ca40c52720ae0d8ff0be228b0442683bf8be3cc74267f54f96aa60a3534',
    win32_amd64: '539b5e42bfd2468ba743f37b8e97007147a3c2146c9e73897690b4a9f33d5d70',
    win32_arm64: '3619fe54f129b57813434b7c8587f3d04958396867be2cf5dc914a409ef6b258',
  },
};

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

async function isVerifiedBinary(file: string, digest: string): Promise<boolean> {
  try {
    const hash = createHash('sha256');
    let head = Buffer.alloc(0);
    for await (const chunk of createReadStream(file)) {
      if (head.length < 4) head = Buffer.concat([head, chunk.subarray(0, 4 - head.length)]);
      hash.update(chunk);
    }
    const magic =
      process.platform === 'win32'
        ? head[0] === 0x4d && head[1] === 0x5a
        : process.platform === 'linux'
          ? head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46
          : // Mach-O: 32/64-bit, either endianness, plus fat binaries.
            [0xfeedface, 0xfeedfacf, 0xcffaedfe, 0xcafebabe].includes(head.readUInt32BE(0));
    return magic && hash.digest('hex') === digest;
  } catch {
    return false;
  }
}

let downloadPromise: Promise<string | null> | null = null;
let pendingCleanup: string | null = null;

/** The caveman-mcp binary path: env override, cache, or a fresh download. */
export async function ensureTrim2Binary(): Promise<string | null> {
  const override = process.env.TERSIO_CAVEMAN_MCP;
  if (override && existsSync(override)) return override;
  const key = platformKey();
  const digest = key && TRIM2_DIGESTS[TRIM2_PIN]?.[key];
  if (!key || !digest) return null;
  const cached = cachedBinary();
  if (existsSync(cached) && (await isVerifiedBinary(cached, digest))) {
    try {
      chmodSync(cached, 0o755);
    } catch {
      // Read-only cache: spawn will surface the failure and callers fail open.
    }
    return cached;
  }
  if (downloadPromise) return downloadPromise;
  downloadPromise = (async (): Promise<string | null> => {
    let tmpDir: string | undefined;
    try {
      if (pendingCleanup) {
        rmSync(pendingCleanup, { recursive: true, force: true });
        pendingCleanup = null;
      }
      mkdirSync(cacheDir(), { recursive: true });
      const asset = `caveman-mcp_${key}`;
      const url = `${RELEASE_BASE}/bin-${TRIM2_PIN}/${asset}`;
      tmpDir = mkdtempSync(path.join(cacheDir(), '.download-'));
      const tmp = path.join(tmpDir, asset);
      await httpsDownload(url, tmp);
      if (!(await isVerifiedBinary(tmp, digest))) return null;
      renameSync(tmp, cached);
      chmodSync(cached, 0o755);
      return cached;
    } catch {
      return null;
    } finally {
      if (tmpDir) {
        try {
          rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          pendingCleanup = tmpDir;
        }
      }
    }
  })().finally(() => {
    downloadPromise = null;
  });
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
      if (this.proc !== proc) return;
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
    proc.stdin?.on('error', (error) => {
      this.fail(proc, error);
      if (proc.exitCode === null && proc.signalCode === null && !proc.killed) proc.kill();
    });
    proc.on('error', (error) => this.fail(proc, error));
    proc.on('exit', () => this.fail(proc, new Error('caveman-mcp codemode exited')));
  }

  private fail(proc: ChildProcess, error: Error): void {
    if (this.proc !== proc) return;
    this.proc = null;
    this.readyPromise = null;
    this.buffer = '';
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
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
    const { promise, resolve, reject } = withResolvers<unknown>();
    const timer = setTimeout(() => {
      const error = new Error('codemode call timed out');
      if (this.proc === proc) {
        this.fail(proc, error);
        if (proc.exitCode === null && proc.signalCode === null && !proc.killed) proc.kill();
      } else {
        this.pending.delete(id);
        reject(error);
      }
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

  async ready(): Promise<void> {
    const proc = this.proc;
    if (proc && (proc.exitCode !== null || proc.signalCode !== null || proc.killed || !proc.stdin?.writable)) {
      this.fail(proc, new Error('caveman-mcp codemode exited'));
    }
    if (!this.readyPromise) {
      const ready = (async () => {
        const binary = await ensureTrim2Binary();
        if (!binary) throw new Error('caveman-mcp binary unavailable');
        this.start(binary);
        await this.send('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'tersio', version: '0' },
        });
        this.notify('notifications/initialized');
      })();
      this.readyPromise = ready;
      void ready.catch(() => {
        if (this.readyPromise !== ready) return;
        const running = this.proc;
        if (running) {
          this.fail(running, new Error('caveman-mcp initialization failed'));
          running.kill();
        } else {
          this.readyPromise = null;
        }
      });
    }
    await this.readyPromise;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    await this.ready();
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
    const code = `return caveman.trim(${JSON.stringify(text)}, ${JSON.stringify(query)}, "smart_max")`;
    const result = await client.callTool('codemode_execute', {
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
    const result = await client.callTool('caveman_retrieve', { recovery_handle: handle });
    if ((result as { isError?: unknown }).isError === true) return null;
    return toolText(result);
  } catch {
    return null;
  }
}
