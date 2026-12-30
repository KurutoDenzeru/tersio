// Agentic benchmark metrics on synthetic session JSONL: no omp, git, or disk.
import { describe, expect, test } from 'vitest';
import {
  deltaPct,
  median,
  openedFiles,
  parseRecords,
  parseSession,
  planRuns,
  renderMarkdown,
  summarize,
  type RunResult,
  type SessionMetrics,
} from '../../bench/agentic/metrics.ts';

describe('agentic benchmark metrics', () => {
  test('parseSession sums assistant usage, counts bash calls and tool output, and skips a truncated line', () => {
    const entries = [
      { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'Run the tests' }] } },
      {
        type: 'message',
        message: {
          role: 'assistant',
          model: 'm1',
          usage: { input: 5, output: 3, cacheRead: 100, cacheWrite: 20, totalTokens: 128, cost: { total: 0.5 } },
        },
      },
      { type: 'custom', customType: 'tool_execution_start', data: { toolName: 'bash', toolCallId: 'c1' } },
      {
        type: 'message',
        message: { role: 'toolResult', toolName: 'bash', content: [{ type: 'text', text: 'hello world' }] },
      },
      { type: 'custom', customType: 'tool_execution_start', data: { toolName: 'grep', toolCallId: 'c2' } },
      {
        type: 'custom',
        customType: 'tool_execution_start',
        data: { toolName: 'read', toolCallId: 'c3', args: { path: 'src/a.ts' } },
      },
      {
        type: 'custom',
        customType: 'tool_execution_start',
        data: { toolName: 'read', toolCallId: 'c4', args: { path: 'src/a.ts' } },
      },
      {
        type: 'custom_message',
        message: {
          role: 'assistant',
          model: 'advisor',
          usage: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0, totalTokens: 2000, cost: { total: 9 } },
        },
      },
      {
        type: 'message',
        message: {
          role: 'assistant',
          model: 'm2',
          usage: { input: 6, output: 4, cacheRead: 3, cacheWrite: 4, totalTokens: 17, cost: { total: 0.25 } },
        },
      },
    ];
    const truncated = '{"type":"message","message":{"role":"assistant","usage":{"input":99';
    const jsonl = `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n${truncated}`;
    expect(parseSession(jsonl)).toEqual({
      model: 'm1',
      turns: 2,
      input: 11,
      output: 7,
      cacheRead: 103,
      cacheWrite: 24,
      totalTokens: 145,
      cost: 0.75,
      toolCalls: 1,
      bashCalls: 1,
      toolChars: 11,
      filesOpened: 1,
      codegraphExplores: 0,
    });
  });

  test('openedFiles lists each read path once', () => {
    const jsonl = [
      JSON.stringify({ type: 'custom', customType: 'tool_execution_start', data: { toolName: 'read', args: { path: 'src/a.ts' } } }),
      JSON.stringify({ type: 'custom', customType: 'tool_execution_start', data: { toolName: 'read', args: { path: 'src/a.ts' } } }),
      JSON.stringify({ type: 'custom', customType: 'tool_execution_start', data: { toolName: 'bash', args: { command: 'ls' } } }),
      JSON.stringify({ type: 'custom', customType: 'tool_execution_start', data: { toolName: 'read', args: { path: 'src/b.ts:10-20,40-50:raw' } } }),
    ].join('\n');
    expect(openedFiles(jsonl)).toEqual(['src/a.ts', 'src/b.ts']);
  });

  test('median takes the middle value, averages the middle pair, and is NaN when empty', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNaN();
  });

  test('deltaPct is the percent change from base, and null when base is zero', () => {
    expect(deltaPct(0.3, 0.2)).toBeCloseTo(-33.33, 2);
    expect(deltaPct(0, 0.2)).toBeNull();
  });

  test('planRuns puts warm-ups first and alternates which condition goes first', () => {
    expect(planRuns(3).map((step) => step.label)).toEqual([
      'warm-base',
      'warm-tersio',
      'base-1',
      'tersio-1',
      'tersio-2',
      'base-2',
      'base-3',
      'tersio-3',
    ]);
  });

  test('renderMarkdown medians leave out warm-ups, which still count as spend', () => {
    const session: SessionMetrics = {
      model: 'm1',
      turns: 1,
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: 0,
      toolCalls: 0,
      bashCalls: 0,
      toolChars: 0,
      filesOpened: 0,
      codegraphExplores: 0,
    };
    const runs: RunResult[] = [
      { ...session, cond: 'base', label: 'warm-base', secs: 45, pass: 'fail', testsEdited: 0, uncovered: null, exit: 0, cost: 9, advisorCost: 0 },
      {
        ...session,
        cond: 'tersio',
        label: 'warm-tersio',
        secs: 60,
        pass: 'fail',
        testsEdited: 0,
        uncovered: null,
        exit: 0,
        cost: 9,
        advisorCost: 0,
      },
      { ...session, cond: 'base', label: 'base-1', secs: 47, pass: 'fail', testsEdited: 0, uncovered: null, exit: 0, cost: 0.2, advisorCost: 0 },
      { ...session, cond: 'base', label: 'base-2', secs: 50, pass: 'fail', testsEdited: 0, uncovered: null, exit: 0, cost: 0.3, advisorCost: 0 },
      { ...session, cond: 'base', label: 'base-3', secs: 47, pass: 'fail', testsEdited: 0, uncovered: null, exit: 0, cost: 0.4, advisorCost: 0 },
      {
        ...session,
        cond: 'tersio',
        label: 'tersio-1',
        secs: 54,
        pass: 'pass',
        testsEdited: 1,
        uncovered: 0,
        exit: 0,
        cost: 0.1,
        advisorCost: 0,
      },
      {
        ...session,
        cond: 'tersio',
        label: 'tersio-2',
        secs: 56,
        pass: 'fail',
        testsEdited: 0,
        uncovered: 0,
        exit: 0,
        cost: 0.2,
        advisorCost: 0,
      },
      {
        ...session,
        cond: 'tersio',
        label: 'tersio-3',
        secs: 43,
        pass: 'fail',
        testsEdited: 0,
        uncovered: 0,
        exit: 0,
        cost: 0.3,
        advisorCost: 0,
      },
    ];
    const summary = summarize(runs);
    expect(renderMarkdown(summary)).toContain('| cost | $0.300 | $0.200 | -33.3% |');
    expect(summary.spent).toBeCloseTo(19.5);
  });

  test('planRuns refuses a repeated condition, whose labels would collide', () => {
    expect(() => planRuns(1, ['base', 'tersio', 'base'])).toThrow('must not contain duplicates');
  });

  test('planRuns rotates the order each round so no condition always goes first or last', () => {
    const steps = planRuns(3, ['base', 'tersio', 'tersio-off']);
    expect(steps.slice(0, 3).map((step) => step.label)).toEqual(['warm-base', 'warm-tersio', 'warm-tersio-off']);
    expect(steps.slice(3).map((step) => step.label)).toEqual([
      'base-1', 'tersio-1', 'tersio-off-1',
      'tersio-2', 'tersio-off-2', 'base-2',
      'tersio-off-3', 'base-3', 'tersio-3',
    ]);
  });

  test('renderMarkdown adds a column and a change from base for each extra condition', () => {
    const session: SessionMetrics = {
      model: 'm1', turns: 1, input: 1, output: 1, cacheRead: 1, cacheWrite: 1, totalTokens: 1, cost: 0.1, toolCalls: 1, bashCalls: 1, toolChars: 1, filesOpened: 1, codegraphExplores: 0,
    };
    const run = (cond: RunResult['cond'], cost: number): RunResult => ({
      ...session, cond, label: `${cond}-1`, secs: 10, pass: 'pass', testsEdited: 0, uncovered: null, exit: 0, cost, advisorCost: 0,
    });
    const table = renderMarkdown(summarize([run('base', 0.1), run('tersio', 0.2), run('tersio-off', 0.15)]));
    expect(table).toContain('| Median | base | tersio | tersio-off | Δ base->tersio | Δ base->tersio-off |');
    expect(table).toContain('| cost | $0.100 | $0.200 | $0.150 | +100.0% | +50.0% |');
  });

  test('parseRecords reads run.sh records and rejects anything else', () => {
    expect(
      parseRecords('{"cond":"tersio","label":"tersio-1","secs":54,"pass":"pass","testsEdited":1,"uncovered":null,"exit":0}\n'),
    ).toEqual([{ cond: 'tersio', label: 'tersio-1', secs: 54, pass: 'pass', testsEdited: 1, uncovered: null, exit: 0 }]);
    expect(() => parseRecords('{"cond":"nope"}\n')).toThrow('not a run record');
  });

  test('the cost row adds advisor spend, and the summary names runs with no session file', () => {
    const session: SessionMetrics = {
      model: 'm1', turns: 1, input: 1, output: 1, cacheRead: 1, cacheWrite: 1, totalTokens: 1, cost: 0, toolCalls: 1, bashCalls: 1, toolChars: 1, filesOpened: 1, codegraphExplores: 0,
    };
    const run = (cond: RunResult['cond'], cost: number, advisorCost: number): RunResult => ({
      ...session, cond, label: `${cond}-1`, secs: 10, pass: 'pass', testsEdited: 0, uncovered: null, exit: 0, cost, advisorCost,
    });
    const table = renderMarkdown(summarize([run('base', 0.1, 0.05), run('tersio', 0.1, 0.1)], ['tersio-2']));
    expect(table).toContain('| cost | $0.150 | $0.200 | +33.3% |');
    expect(table).toContain('Skipped 1 run with no session file: tersio-2.');
  });
});
