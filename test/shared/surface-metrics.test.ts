// Surface benchmark metrics on synthetic session JSONL: no omp, git, or disk.
import { describe, expect, test } from 'vitest';
import { median, parseReply, passes, PROMPTS, sentenceCount } from '../../bench/surface/metrics.ts';

describe('surface benchmark metrics', () => {
  test('parseReply sums assistant text with reasoning counted out', () => {
    const entries = [
      JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'Explain.' }] } }),
      JSON.stringify({
        type: 'message',
        message: {
          role: 'assistant',
          model: 'm1',
          content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'One. Two. Three.' }],
          usage: { output: 30, reasoningTokens: 10, totalTokens: 1000 },
        },
      }),
      '{"type":"message","message":{"role":"assistant","usage":{"output":9',
    ].join('\n');
    expect(parseReply(entries)).toEqual({ model: 'm1', replyTokens: 20, totalTokens: 1000, text: 'One. Two. Three.' });
  });

  test('sentenceCount counts terminal punctuation and ignores empty parts', () => {
    expect(sentenceCount('One. Two. Three.')).toBe(3);
    expect(sentenceCount('One. Two.')).toBe(2);
    expect(sentenceCount('   ')).toBe(0);
  });

  test('passes needs every keyword group and, on prose, exactly three sentences', () => {
    const p3 = PROMPTS.prose[2];
    const good = 'A cache stores the response. A later request reuses it. This cuts server load.';
    expect(passes('prose', p3, good)).toBe(true);
    expect(passes('prose', p3, 'A cache stores the response. A later request reuses it.')).toBe(false);
    expect(passes('prose', p3, 'A cache stores the response. A later request reuses it. Nothing about traffic.')).toBe(false);
    const c1 = PROMPTS.code[0];
    expect(passes('code', c1, 'function chunk() {} function chunkLazy() {}')).toBe(true);
    expect(passes('code', c1, 'function chunk() {}')).toBe(false);
  });

  test('median takes the middle value and averages the middle pair', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
});
