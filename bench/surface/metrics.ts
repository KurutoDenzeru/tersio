// Pure helpers for the prose and code surfaces: the fixed prompts, omp session JSONL in, gate and token results out.
import { isRecord } from '../../extensions/shared/utils.ts';

export type Surface = 'prose' | 'code';

export interface Prompt {
  id: string;
  text: string;
  /** Keyword groups; a group matches when any term is a substring of the reply. Code prompts list the required names. */
  groups: string[][];
}

export const PROMPTS: Record<Surface, Prompt[]> = {
  prose: [
    {
      id: 'P1',
      text: 'Explain in three sentences how a database connection pool improves throughput under load.',
      groups: [['reus'], ['connection'], ['overhead', 'cost'], ['concurren', 'wait']],
    },
    {
      id: 'P2',
      text: 'Explain in three sentences why an index speeds up a database query.',
      groups: [['index'], ['quer'], ['scan', 'search', 'tree', 'lookup'], ['rows', 'table', 'data', 'disk']],
    },
    {
      id: 'P3',
      text: 'Explain in three sentences how HTTP caching reduces server load.',
      groups: [['cach'], ['server', 'origin', 'backend'], ['load', 'bandwidth', 'request', 'traffic']],
    },
  ],
  code: [
    {
      id: 'C1',
      text: 'Write a TypeScript function `chunk<T>(items: T[], size: number): T[][]` that splits an array into fixed-size chunks, and `chunkLazy` that yields chunks from an iterable without materializing the whole array.',
      groups: [['chunk'], ['chunkLazy']],
    },
    {
      id: 'C2',
      text: 'Write a TypeScript `debounce` and a `throttle`, both with the signature `(fn: (...args: T) => void, ms: number)`.',
      groups: [['debounce'], ['throttle']],
    },
    {
      id: 'C3',
      text: 'Write a TypeScript `groupBy<T, K extends PropertyKey>(items: T[], key: (item: T) => K): Record<K, T[]>` and `countBy` with the same inputs returning `Record<K, number>`.',
      groups: [['groupBy'], ['countBy']],
    },
  ],
};

/** The control prompt prefix: a plain short-answer instruction, the reference for a mode's own gain. */
export const CONTROL_PREFIX = 'Answer concisely.\n';

export interface ReplyMetrics {
  model: string | null;
  /** Assistant text tokens with reasoning counted out. */
  replyTokens: number;
  totalTokens: number;
  text: string;
}

/** Sums one session's assistant replies: usage, and the text the gate reads. */
export function parseReply(jsonl: string): ReplyMetrics {
  const metrics: ReplyMetrics = { model: null, replyTokens: 0, totalTokens: 0, text: '' };
  for (const line of jsonl.split('\n')) {
    if (line.trim() === '') continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(entry) || entry.type !== 'message' || !isRecord(entry.message)) continue;
    const message = entry.message;
    if (message.role !== 'assistant') continue;
    if (metrics.model === null && typeof message.model === 'string') metrics.model = message.model;
    const usage = isRecord(message.usage) ? message.usage : {};
    const output = typeof usage.output === 'number' ? usage.output : 0;
    const reasoning = typeof usage.reasoningTokens === 'number' ? usage.reasoningTokens : 0;
    metrics.replyTokens += output - reasoning;
    if (typeof usage.totalTokens === 'number') metrics.totalTokens += usage.totalTokens;
    const blocks: unknown[] = Array.isArray(message.content) ? message.content : [];
    for (const block of blocks) {
      if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') metrics.text += block.text;
    }
  }
  return metrics;
}

/** Sentence count by terminal punctuation: a code block counts its own sentences, so the prose gate is prose only. */
export function sentenceCount(text: string): number {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter((part) => /[A-Za-z0-9]/.test(part)).length;
}

/** The gate: every keyword group matches, and prose is exactly three sentences. */
export function passes(surface: Surface, prompt: Prompt, text: string): boolean {
  const lower = text.toLowerCase();
  const keywords = prompt.groups.every((group) => group.some((term) => lower.includes(term.toLowerCase())));
  if (!keywords) return false;
  return surface === 'prose' ? sentenceCount(text) === 3 : true;
}

/** The mean of the two middle values for an even count; NaN when there are none. */
export function median(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
