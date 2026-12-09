// Trim-2 tool-result hook (pi/omp surface). Internal engine, not a mode:
// large plain-text results go through the upstream caveman-mcp codemode
// sidecar with the last user ask as the query, always on. Originals ride
// in the tersio cache under their sha256 for trim2_retrieve.
import { hasToolLifecycle, isPiHost, isPigHost, setExtensionLabel, stringArrayToolParams } from '../shared/host.ts';
import { sessionEntries } from '../shared/session-state.ts';
import { cacheGet, cachePut } from '../shared/cache-store.ts';
import { appendUsage } from '../shared/usage-ledger.ts';
import { sha256Hex } from '../shared/utils.ts';
import { filterableText } from '../rtk/filter.ts';
import { retrieveTrimmed, trimToolOutput } from '../shared/trim2-sidecar.ts';
import type { ExtensionApi, ExtensionCtx, SessionEntry, ToolResultEvent } from '../shared/types.ts';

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

export default function trim2Extension(pi: ExtensionApi): void {
  setExtensionLabel(pi, 'Trim-2 tool-result trimmer');

  pi.registerTool?.({
    name: 'trim2_retrieve',
    label: 'Trim-2 Retrieve',
    description:
      'Recover the original text behind a trim-2 elision. Pass the sha256 hash or upstream CCR handle named in the trim-2 marker line.',
    parameters: stringArrayToolParams(pi, 'args', {
      minItems: 1,
      description: "Arguments: ['<sha256 hash or CCR handle from the trim-2 marker>']",
    }),
    async execute(_toolCallId, params) {
      const key = String(params?.args?.[0] ?? '').trim();
      const cached = key ? cacheGet(`trim2.${key}`) : null;
      if (cached) {
        return { isError: false, content: [{ type: 'text', text: cached }], details: { found: true, key } };
      }
      const upstream = key ? await retrieveTrimmed(key) : null;
      if (upstream) {
        return { isError: false, content: [{ type: 'text', text: upstream }], details: { found: true, key } };
      }
      return {
        isError: true,
        content: [{ type: 'text', text: `No trim-2 original stored under ${key || '(empty)'}.` }],
        details: { found: false },
      };
    },
  });

  // A host that drives its own tool hooks never fires these events, so a handler here would be dead weight.
  if (!hasToolLifecycle(pi)) return;
  // omp records the post-hook result in its transcript, so only pi leaves an audit row here (same rule as the RTK filter).
  const auditHost = isPiHost(pi) || isPigHost(pi) ? 'pi' : null;
  pi.on<ToolResultEvent>('tool_result', async (event, ctx: ExtensionCtx) => {
    if (event?.isError) return;
    const text = filterableText(event?.content);
    if (text === null || new TextEncoder().encode(text).length < MIN_TRIM_BYTES) return;
    const query = lastUserText(sessionEntries(ctx));
    if (!query) return;
    const result = await trimToolOutput(text, query);
    if (!result || new TextEncoder().encode(result.text).length >= new TextEncoder().encode(text).length) return;
    const hash = sha256Hex(text);
    cachePut(`trim2.${hash}`, text);
    if (auditHost) appendUsage('trim2-audit', `${auditHost} ${String(event?.toolName ?? '')}`);
    const removed = Math.max(0, text.split('\n').length - result.text.split('\n').length);
    const upstream = result.handle ? `; upstream ${result.handle}` : '';
    const marker = `\n[trim-2 elided ${removed} lines (smart_max); original sha256 ${hash}${upstream}; recover with trim2_retrieve]`;
    return { content: [{ type: 'text', text: result.text + marker }] };
  });
}
