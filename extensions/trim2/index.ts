// Trim-2 tool-result hook (host-neutral engine; pi/OMP register it as an extension,
// OpenCode and DSH call it from their tool hooks). Internal engine, not a mode:
// large plain-text results go through the upstream caveman-mcp codemode
// sidecar with the last user ask as the query when explicitly enabled. Originals ride
// in the tersio cache under their sha256 for trim2_retrieve.
import {
    hasToolLifecycle,
    hostIdOf,
    isOmpHost,
    isPigHost,
    isPiHost,
    setExtensionLabel,
    stringArrayToolParams,
} from '../shared/host.ts';
import {sessionEntries} from '../shared/session-state.ts';
import {cacheGet, cachePut, cachePutIfAbsent} from '../shared/cache-store.ts';
import {appendTrim2Stat, appendUsage, type Trim2Host} from '../shared/usage-ledger.ts';
import {readTrim2Default} from '../shared/plugin-settings.ts';
import {sha256Hex} from '../shared/utils.ts';
import {filterableText} from '../rtk/filter.ts';
import {retrieveTrimmed, trimToolOutput} from '../shared/trim2-sidecar.ts';
import type {ExtensionApi, ExtensionCtx, SessionEntry, ToolResultEvent} from '../shared/types.ts';

/** Below this the sidecar call costs more attention than the cut returns. */

const MIN_TRIM_BYTES = 4096;

function textPart(p: unknown): string {
  if (!p || typeof p !== 'object' || !('type' in p) || p.type !== 'text' || !('text' in p)) return '';
  return typeof p.text === 'string' ? p.text : '';
}

/** The last user ask in the branch, as plain text (query for trim-2). */
function lastUserText(entries: SessionEntry[]): string {
  for (let i = entries.length - 1; i >= 0; i--) {
    const raw: unknown = entries[i];
    if (!raw || typeof raw !== 'object' || !('type' in raw) || raw.type !== 'message' || !('message' in raw)) continue;
    const msg: unknown = raw.message;
    if (!msg || typeof msg !== 'object' || !('role' in msg) || msg.role !== 'user' || !('content' in msg)) continue;
    const content: unknown = msg.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      const text = content.map(textPart).join('');
      if (text) return text;
    }
  }
  return '';
}

/** Trim one result text with the last user ask; returns the replacement text, or null to keep the original. */
export async function trimToolResult(
  host: Trim2Host,
  text: string,
  query: string,
  auditHost: string | null,
  toolName: string,
  artifacts: string[],
): Promise<string | null> {
  const originalBytes = Buffer.byteLength(text);
  if (originalBytes < MIN_TRIM_BYTES) return null;
  if (!query) return null;
  const result = await trimToolOutput(text, query);
  if (!result || Buffer.byteLength(result.text) >= originalBytes) return null;
  const hash = sha256Hex(text);
  const removed = Math.max(0, text.split('\n').length - result.text.split('\n').length);
  let cached = false;
  for (let length = 8; length <= hash.length; length += 2) {
    const id = `t2_${hash.slice(0, length)}`;
    const recover = host === 'omp' ? `trim2_retrieve --args ${id}` : `trim2_retrieve using ${id}`;
    const spill = artifacts
      .map((artifactId) => `\n[OMP output artifact (may be capped): local://${artifactId}.log]`)
      .join('');
    const marker = `\n[trim-2 elided ${removed} lines (smart_max); recover with ${recover}]${spill}`;
    if (Buffer.byteLength(result.text + marker) >= originalBytes) return null;
    if (!cached) {
      if (!cachePut(`trim2.${hash}`, text)) return null;
      cached = true;
    }
    const reserved = cachePutIfAbsent(`trim2.id.${id}`, hash);
    if (reserved === null) return null;
    if (reserved !== hash) continue;
    if (auditHost) appendUsage('trim2-audit', `${auditHost} ${toolName}`);
    appendTrim2Stat(host, originalBytes - Buffer.byteLength(result.text + marker));
    return result.text + marker;
  }
  return null;
}

export interface Trim2Retrieve {
  isError: boolean;
  text: string;
  found: boolean;
  key: string;
}

/** Recover the original text behind a trim-2 marker; shared by every host's trim2_retrieve tool. */
export async function retrieveTrim2(host: Trim2Host, rawArgs: readonly unknown[]): Promise<Trim2Retrieve> {
  const args = rawArgs.map((arg) => String(arg ?? ''));
  const key = String(args[0] ?? '').trim();
  const start = Number(args[1]);
  const end = Number(args[2]);
  if (
    (args.length !== 1 && args.length !== 3) ||
    !key ||
    (args.length === 3 &&
      (!/^[1-9]\d*$/.test(args[1]) ||
        !/^[1-9]\d*$/.test(args[2]) ||
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start > end))
  ) {
    return {
      isError: true,
      text: 'Invalid arguments: provide a short ID, hash or handle, optionally followed by inclusive 1-based start and end lines.',
      found: false,
      key,
    };
  }
  const hashKey = /^[0-9a-f]{64}$/.test(key);
  const shortId = key.startsWith('t2_');
  const hash = shortId ? cacheGet(`trim2.id.${key}`) : hashKey ? key : null;
  const original = shortId
    ? /^t2_[0-9a-f]{8,64}$/.test(key) && hash && /^[0-9a-f]{64}$/.test(hash) && hash.startsWith(key.slice(3))
      ? cacheGet(`trim2.${hash}`)
      : null
    : (cacheGet(`trim2.${key}`) ?? (await retrieveTrimmed(key)));
  if (original !== null && (hash === null || sha256Hex(original) === hash)) {
    if (args.length === 3) {
      const lines = original.split('\n');
      if (end > lines.length) {
        return { isError: true, text: `Invalid line range: original has ${lines.length} lines.`, found: true, key };
      }
      appendTrim2Stat(host, 'retrieval');
      return { isError: false, text: lines.slice(start - 1, end).join('\n'), found: true, key };
    }
    appendTrim2Stat(host, 'retrieval');
    return { isError: false, text: original, found: true, key };
  }
  return { isError: true, text: `No trim-2 original stored under ${key || '(empty)'}.`, found: false, key };
}

export default function trim2Extension(pi: ExtensionApi): void {
  const host = hostIdOf(pi);
  const enabled = process.env.TERSIO_TRIM2 === '1' || readTrim2Default(host);

  pi.registerTool?.({
    name: 'trim2_retrieve',
    label: 'Trim-2 Retrieve',
    description:
      'Recover the original text behind a trim-2 elision by short ID, hash or upstream CCR handle; optionally select an inclusive 1-based line range.',
    parameters: stringArrayToolParams(pi, 'args', {
      minItems: 1,
      description:
        "Arguments: ['<short ID, hash or CCR handle>'] or ['<short ID, hash or CCR handle>', '<start line>', '<end line>']",
    }),
    async execute(_toolCallId, params) {
      const outcome = await retrieveTrim2(host, Array.isArray(params?.args) ? params.args : []);
      return {
        isError: outcome.isError,
        content: [{ type: 'text', text: outcome.text }],
        details: { found: outcome.found, key: outcome.key },
      };
    },
  });

  if (!enabled) return;
  setExtensionLabel(pi, 'Trim-2 tool-result trimmer');

  // A host that drives its own tool hooks never fires these events, so a handler here would be dead weight.
  if (!hasToolLifecycle(pi)) return;
  // omp records the post-hook result in its transcript, so only pi leaves an audit row here (same rule as the RTK filter).
  const auditHost = isPiHost(pi) || isPigHost(pi) ? 'pi' : null;
  pi.on<ToolResultEvent>('tool_result', async (event, ctx: ExtensionCtx) => {
    if (event?.isError || event?.toolName === 'trim2_retrieve') return;
    const command = event?.input?.command;
    const details = (
      event as ToolResultEvent & {
        details?: {
          toolCommands?: unknown;
          meta?: {
            truncation?: { artifactId?: unknown };
            minimized?: { artifactId?: unknown };
            limits?: { columnTruncated?: { artifactId?: unknown } };
          };
          spotlight?: { original?: { url?: unknown } };
        };
      }
    )?.details;
    const dispatches = details?.toolCommands;
    if (event?.toolName === 'bash') {
      if (
        Array.isArray(dispatches) &&
        dispatches.every(
          (item) =>
            item !== null && typeof item === 'object' && typeof item.tool === 'string' && typeof item.mode === 'string',
        )
      ) {
        if (dispatches.some((item) => item.tool === 'trim2_retrieve' && item.mode === 'execute')) return;
      } else if (typeof command === 'string' && command.includes('trim2_retrieve')) return;
    }
    const text = filterableText(event?.content);
    if (text === null) return;
    const spotlightUrl = details?.spotlight?.original?.url;
    const spotlightId = typeof spotlightUrl === 'string' ? /^local:\/\/(\d+)\.log$/.exec(spotlightUrl)?.[1] : undefined;
    const artifacts =
      isOmpHost(pi) && event?.toolName === 'bash'
        ? [
            ...new Set(
              [
                details?.meta?.truncation?.artifactId,
                details?.meta?.limits?.columnTruncated?.artifactId,
                details?.meta?.minimized?.artifactId,
                spotlightId,
              ].filter((id): id is string => typeof id === 'string' && /^\d+$/.test(id)),
            ),
          ]
        : [];
    const trimmed = await trimToolResult(host, text, lastUserText(sessionEntries(ctx)), auditHost, String(event?.toolName ?? ''), artifacts);
    if (trimmed !== null) return { content: [{ type: 'text', text: trimmed }] };
  });
}
