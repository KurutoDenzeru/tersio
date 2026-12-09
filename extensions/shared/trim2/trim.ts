// Query-aware line selection ported from JuliusBrussee/caveman v5.1.0
// engine/trim2/trim.go (Apache-2.0): operating points, shape detection,
// refusal checks, Viterbi selection, and shape-aware rendering. Slimmed port: stage-1 scoring only.
import {
  byteLen,
  blockHeaders,
  compoundTerms,
  containsAny,
  ERROR_WORDS,
  exactCaseSymbols,
  hasAnyPrefix,
  hasPathLine,
  indentOf,
  isClosingPunct,
  isCommentLine,
  isImportDecl,
  isKeyValue,
  isNoiseLogLine,
  trimSuffixCR,
  isReturnControl,
  isTimestampLogLine,
  lineFeatures,
  queryBasenames,
  SECTION_PREFIXES,
  SIG_WORDS,
  stripLineNumberDetailed,
  stripLineNumberInfo,
  template,
  tokenize,
  trimSpace,
  VAGUE_FILLER_WORDS,
} from './features.ts';
import { embeddedModel, forestProbability, type Forest } from './model.ts';

const MAX_CONTEXT_BYTES = 8 << 20;
const MAX_CONTEXT_LINES = 200_000;
const MAX_QUERY_BYTES = 8 << 10;

export type Shape = 'code' | 'diff' | 'log' | 'grep' | 'structured' | 'prose';

export interface Policy {
  floor: number;
  absFloor: number;
  mass: number;
  lambda: number;
  probPower: number;
  tokenBeta: number;
  markerTokens: number;
  cohesion: number;
  relMix: number;
  meanScale: number;
  shapeScale: Record<string, number>;
  topK: number;
  context: number;
  padMinShare: number;
  codeContext: number;
  codePadMinShare: number;
  headers: number;
  codeHeaders: number;
  keepHead: number;
  keepTail: number;
  gap: number;
  maxGapBytes: number;
  minChars: number;
  minCodeChars: number;
  minQueryTerms: number;
  minCut: number;
}

function point(overrides: Partial<Policy>): Policy {
  return {
    floor: 0,
    absFloor: 0,
    mass: 0,
    lambda: 0.013,
    probPower: 1.0,
    tokenBeta: 0.5,
    markerTokens: 5.5,
    cohesion: 0.02,
    relMix: 0,
    meanScale: 0.4,
    shapeScale: { code: 0.85, diff: 1.0, grep: 1.2, structured: 1.15, log: 1.45, prose: 1.05 },
    topK: 3,
    context: 0,
    padMinShare: 0,
    codeContext: 1,
    codePadMinShare: 0,
    headers: 1,
    codeHeaders: 3,
    keepHead: 0,
    keepTail: 0,
    gap: 1,
    maxGapBytes: 40,
    minChars: 512,
    minCodeChars: 900,
    minQueryTerms: 2,
    minCut: 0.05,
    ...overrides,
  };
}

// Operating points from the Go table; balanced carries the shared defaults.
export const POINTS: Record<string, Policy> = {
  conservative: point({
    lambda: 0.006,
    probPower: 1.15,
    meanScale: 0.85,
    minCodeChars: 1200,
    shapeScale: { code: 0.9, diff: 1.05, grep: 1.25, structured: 1.2, log: 1.5, prose: 1.25 },
  }),
  balanced: point({}),
  aggressive: point({
    lambda: 0.0155,
    probPower: 1.05,
    codeContext: 0,
    codeHeaders: 2,
    minCodeChars: 512,
    minQueryTerms: 1,
    shapeScale: { code: 0.95, diff: 1.05, grep: 1.25, structured: 1.2, log: 1.5, prose: 1.15 },
  }),
  max: point({
    lambda: 0.019,
    probPower: 1.15,
    codeContext: 0,
    codeHeaders: 2,
    minCodeChars: 512,
    minQueryTerms: 1,
    shapeScale: { code: 1.0, diff: 1.05, grep: 1.25, structured: 1.2, log: 1.45, prose: 1.15 },
  }),
  smart_max: point({ lambda: 0.019, probPower: 1.15, shapeScale: {} }),
};

export const DEFAULT_POINT = 'balanced';

export interface TrimOptions {
  point?: string;
  policy?: Policy;
}

export interface TrimResult {
  output: string;
  keptLines: number;
  removedLines: number;
  point: string;
  policy: Policy;
  unchanged: boolean;
  reason: string;
}

const EMPTY_POLICY: Policy = {
  floor: 0,
  absFloor: 0,
  mass: 0,
  lambda: 0,
  probPower: 0,
  tokenBeta: 0,
  markerTokens: 0,
  cohesion: 0,
  relMix: 0,
  meanScale: 0,
  shapeScale: {},
  topK: 0,
  context: 0,
  padMinShare: 0,
  codeContext: 0,
  codePadMinShare: 0,
  headers: 0,
  codeHeaders: 0,
  keepHead: 0,
  keepTail: 0,
  gap: 0,
  maxGapBytes: 0,
  minChars: 0,
  minCodeChars: 0,
  minQueryTerms: 0,
  minCut: 0,
};

function lineCount(context: string): number {
  const t = context.endsWith('\n') ? context.slice(0, -1) : context;
  return t.split('\n').length;
}

function normByteLen(s: string): number {
  return byteLen(s) - (s.match(/\r\n/g)?.length ?? 0);
}

const MARKER_LINE_RE = /^[ \t]*… \d+ lines?(?: \([^\n]{1,140}\))? …[ \t\r]*$/gm;

function unchanged(context: string, name: string, policy: Policy, reason: string): TrimResult {
  return {
    output: context,
    keptLines: lineCount(context),
    removedLines: 0,
    point: name,
    policy,
    unchanged: true,
    reason,
  };
}

/** Keep the lines of context the query needs; fails closed to the input. */
export function compress(context: string, query: string, opts: TrimOptions = {}): TrimResult {
  let name = opts.point ?? '';
  let policy: Policy;
  if (opts.policy) {
    name = 'custom';
    policy = opts.policy;
  } else {
    if (name === '') name = DEFAULT_POINT;
    const p = POINTS[name];
    if (!p) return unchanged(context, name, { ...EMPTY_POLICY }, 'unknown operating point');
    policy = { ...p, shapeScale: { ...p.shapeScale } };
  }
  const nLines = lineCount(context);
  if (trimSpace(query) === '') return unchanged(context, name, policy, 'no query');
  if (byteLen(context) < policy.minChars) return unchanged(context, name, policy, 'context below the minimum size');
  if (byteLen(context) > MAX_CONTEXT_BYTES) return unchanged(context, name, policy, 'context over 8 MiB');
  if (nLines > MAX_CONTEXT_LINES) return unchanged(context, name, policy, 'context over 200,000 lines');
  if (nLines <= Math.max(3, policy.topK)) return unchanged(context, name, policy, 'cut below the minimum');
  if (context.includes('…') && MARKER_LINE_RE.test(context)) {
    return unchanged(context, name, policy, 'context has a line that reads as an elision marker');
  }
  const splitLines = context.split('\n');
  const shape = classifyShape(splitLines);
  if (!opts.policy && name === 'smart_max') {
    const smartMinTerms = policy.minQueryTerms;
    policy = { ...(shape === 'code' || shape === 'diff' ? POINTS.balanced : POINTS.max) };
    if (smartMinTerms > policy.minQueryTerms) policy.minQueryTerms = smartMinTerms;
  }
  if (policy.minQueryTerms > 0 && isExhaustiveQuery(query)) {
    return unchanged(context, name, policy, 'exhaustive query');
  }
  if (policy.minQueryTerms > 0 && isVagueQuery(query, policy.minQueryTerms)) {
    return unchanged(context, name, policy, 'vague query');
  }
  if (policy.minCodeChars > policy.minChars && byteLen(context) < policy.minCodeChars && shape === 'code') {
    return unchanged(context, name, policy, 'small active code file');
  }
  let lines: string[];
  let scores: number[];
  try {
    const scored = scoreWith(embeddedModel(), context, query);
    lines = scored.lines;
    scores = scored.scores;
  } catch (e) {
    return unchanged(context, name, policy, e instanceof Error ? e.message : String(e));
  }
  const applied = applyPolicy(policy, lines, scores);
  const out = applied.output;
  if (normByteLen(out) > normByteLen(context) * (1 - policy.minCut)) {
    return unchanged(context, name, policy, 'cut below the minimum');
  }
  return {
    output: out,
    keptLines: applied.kept,
    removedLines: nLines - applied.kept,
    point: name,
    policy,
    unchanged: false,
    reason: '',
  };
}

/** Per-line keep probabilities from the embedded model; blank lines score 0. */
export function score(context: string, query: string): { lines: string[]; scores: number[] } {
  if (byteLen(context) > MAX_CONTEXT_BYTES) throw new Error('context over 8 MiB');
  if (lineCount(context) > MAX_CONTEXT_LINES) throw new Error('context over 200,000 lines');
  return scoreWith(embeddedModel(), context, query);
}

function scoreWith(m: Forest, context: string, query: string): { lines: string[]; scores: number[] } {
  const { lines, rows } = lineFeatures(context, query);
  const scores = lines.map((line, i) => (trimSpace(line) !== '' ? forestProbability(m, rows[i]) : 0));
  return { lines, scores };
}

const CODE_EXTRA_PREFIXES: readonly string[] = [
  '#!/',
  'set -',
  'export ',
  'echo ',
  'rsync ',
  'systemctl ',
  'chmod ',
  'mkdir ',
  'create table ',
  'create policy ',
  'create or replace ',
  'create index ',
  'create function ',
  'create view ',
  'select ',
  'insert into ',
  'alter table ',
  'drop table ',
  'update ',
  'delete from ',
  'with check ',
  'resource "',
  'data "',
  'module "',
  'variable "',
  'output "',
  'provider "',
  'terraform {',
  'from ',
  'workdir ',
  'copy ',
  'run ',
  'env ',
  'expose ',
  'cmd ',
  'entrypoint ',
  'arg ',
  '.phony:',
  'elif ',
  'else:',
  'except ',
  'finally:',
  'try:',
  'with ',
  'yield ',
  'raise ',
];
const LOGFMT_LEVEL_RE =
  /(?:\blevel=(?:info|debug|trace|warn|warning|error|fatal|panic)\b|"level"\s*:\s*"(?:info|debug|trace|warn|warning|error|fatal|panic)"|\[(?:info|debug|trace|warn|warning|error|fatal|crit)\])/i;

function sampleShapeIndices(lines: readonly string[]): number[] {
  const nonBlank: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (trimSpace(lines[i]) !== '') nonBlank.push(i);
  }
  if (nonBlank.length <= 90) return nonBlank;
  const out: number[] = [];
  out.push(...nonBlank.slice(0, 45));
  let midStart = Math.floor((nonBlank.length - 25) / 2);
  if (midStart < 45) midStart = 45;
  const midEnd = Math.min(nonBlank.length - 20, midStart + 25);
  if (midEnd > midStart) out.push(...nonBlank.slice(midStart, midEnd));
  out.push(...nonBlank.slice(nonBlank.length - 20));
  return out;
}

function isDelimitedTableRow(s: string, sep: string): number {
  const n = s.split(sep).length - 1;
  if (n < 2) return 0;
  if (sep === ',') {
    const spaced = s.split(', ').length - 1;
    if (spaced === n && (s.endsWith('.') || s.endsWith(';') || s.includes(' and '))) return 0;
  }
  return n + 1;
}

/** Coarse payload shape from up to 90 sampled lines. Safety-critical labels stay exact: diff headers, log timestamps, and code signals drive pinning, rails, and the small-code refusal. */
export function classifyShape(lines: readonly string[]): Shape {
  const idxs = sampleShapeIndices(lines);
  if (idxs.length === 0) return 'prose';
  let sampled = 0;
  let diffHdr = 0;
  let diffHit = 0;
  let json = 0;
  let kv = 0;
  let grep = 0;
  let arrow = 0;
  let code = 0;
  let strong = 0;
  let head = 0;
  let err = 0;
  let noise = 0;
  let ts = 0;
  let trace = 0;
  let totalLen = 0;
  for (const idx of idxs) {
    const line = lines[idx].endsWith('\r') ? lines[idx].slice(0, -1) : lines[idx];
    const det = stripLineNumberDetailed(line);
    const tb = trimSpace(det.body);
    if (tb === '') continue;
    sampled++;
    totalLen += byteLen(tb);
    const bo = tb.toLowerCase();
    if (det.isArrow) arrow++;
    if (
      bo.startsWith('diff --git') ||
      bo.startsWith('@@ ') ||
      bo.startsWith('@@-') ||
      bo.startsWith('+++ ') ||
      bo.startsWith('--- a/')
    ) {
      diffHdr++;
      diffHit++;
    } else if (
      (bo.startsWith('+') && !bo.startsWith('+++')) ||
      (bo.startsWith('-') && !bo.startsWith('---') && !bo.startsWith('- ') && !bo.startsWith('--'))
    ) {
      diffHit++;
    }
    if (bo.startsWith('"') && bo.includes('":')) json++;
    if (tb.startsWith('{') && tb.endsWith('}')) json++;
    if (isKeyValue(bo)) kv++;
    if (hasPathLine(tb)) grep++;
    if (isTimestampLogLine(tb)) ts++;
    if (
      bo.startsWith('traceback (most recent call last)') ||
      bo.startsWith('goroutine ') ||
      (bo.startsWith('panic:') && !bo.includes('(')) ||
      (bo.includes('file "') && bo.includes(', line '))
    ) {
      trace++;
    }
    const isHead =
      tb.startsWith('#') &&
      tb.replace(/^#+/, '').startsWith(' ') &&
      !bo.startsWith('#include') &&
      !bo.startsWith('#!/');
    if (isHead) head++;
    const isStrong =
      hasAnyPrefix(bo, SIG_WORDS) ||
      isReturnControl(bo) ||
      isImportDecl(bo) ||
      isClosingPunct(bo) ||
      hasAnyPrefix(bo, CODE_EXTRA_PREFIXES);
    if (isStrong) strong++;
    if (
      isStrong ||
      (isCommentLine(bo) && !isHead) ||
      ((bo.includes('{') || bo.includes('}') || bo.includes(';')) && !bo.startsWith('"') && !tb.startsWith('{')) ||
      (bo.includes(' = ') && !bo.startsWith('"')) ||
      det.body.startsWith('\t')
    ) {
      code++;
    }
    if (containsAny(bo, ERROR_WORDS)) err++;
    if (isNoiseLogLine(tb, bo, bo) || LOGFMT_LEVEL_RE.test(tb)) noise++;
  }
  if (sampled === 0) return 'prose';
  const f = sampled;
  if (diffHdr >= 1 && diffHit / f >= 0.04) return 'diff';
  if (trace >= 2 || ts / f >= 0.25 || noise / f >= 0.25) return 'log';
  if (json / f >= 0.2 || kv / f >= 0.45) return 'structured';
  if (grep / f >= 0.25 && strong / f < 0.15) return 'grep';
  if (arrow / f >= 0.3 || strong / f >= 0.15 || code / f >= 0.25) return 'code';
  if (head >= 1) return 'prose';
  if (err / f >= 0.08 || totalLen / f < 90) return 'log';
  return 'prose';
}

const WHOLE_CONTENT_EXHAUSTIVE_RE =
  /(?:\b(?:review|audit|check|read|inspect|summarize|explain)\s+(?:the\s+|this\s+)?(?:whole|entire|full|complete|all)\b|\b(?:count|list|find|check|verify|enumerate|show|give|extract|compare|sum|total|dump|print)\s+(?:me\s+)?(?:all|every)\b|\bhow\s+many\b|\b(?:count|sum|enumerate)\s+(?:the\s+)?\w+\b|\bwhat\s+are\s+all\b|\bwhich\s+files\b|\blist\s+(?:the\s+)?(?:endpoints|routes|functions|methods|keys|vars|variables|env|environment|errors|tests|files|items|rows|records|imports|dependencies|fields|options|flags)\b|\bevery\s+(?:single\s+)?(?:line|file|occurrence|match|instance|item|test|error|function|method|route|endpoint|field|key|row|record|entry|warning|import|config|case|branch|call|note)\b|\bline\s+by\s+line\b|(?:逐行|整个文件|所有函数|全部文件|列出所有|统计所有|todo\s+el\s+archivo|l[ií]nea\s+por\s+l[ií]nea))/i;
const BARE_CONTINUATION_RE =
  /^\s*(?:fix\s+it|continue|proceed|go\s+ahead|yes|ok|okay|do\s+it|looks?\s+good|lgtm|ship\s+it)[\s.,!?]*$/i;

/** True when the query asks for the whole payload (Go: IsWholeContentQuery). */
export function isWholeContentQuery(query: string): boolean {
  const q = trimSpace(query);
  if (q.length === 0) return false;
  const qb = new TextEncoder().encode(q);
  if (qb.length <= MAX_QUERY_BYTES) return WHOLE_CONTENT_EXHAUSTIVE_RE.test(q);
  const head = new TextDecoder().decode(qb.subarray(0, MAX_QUERY_BYTES / 2));
  const tail = new TextDecoder().decode(qb.subarray(qb.length - MAX_QUERY_BYTES / 2));
  return WHOLE_CONTENT_EXHAUSTIVE_RE.test(head) || WHOLE_CONTENT_EXHAUSTIVE_RE.test(tail);
}

function isExhaustiveQuery(query: string): boolean {
  const q = trimSpace(query);
  if (q.length === 0) return false;
  if (isWholeContentQuery(q)) return true;
  return BARE_CONTINUATION_RE.test(q);
}

function isVagueQuery(query: string, minTerms: number): boolean {
  if (compoundTerms(query).length > 0 || exactCaseSymbols(query).length > 0 || queryBasenames(query).length > 0) {
    return false;
  }
  const { words } = tokenize(query);
  let info = 0;
  for (const w of words) {
    if (byteLen(w) >= 2 && VAGUE_FILLER_WORDS[w] !== true) {
      info++;
      if (info >= minTerms) return false;
    }
  }
  return true;
}

/** True when a query must fail closed verbatim under the named point. */
export function shouldRefuseQuery(query: string, point: string): boolean {
  if (trimSpace(query) === '') return true;
  const p = POINTS[point === '' ? DEFAULT_POINT : point];
  if (!p) return true;
  if (p.minQueryTerms <= 0) return false;
  return isExhaustiveQuery(query) || isVagueQuery(query, p.minQueryTerms);
}

function fastLineTokens(line: string): number {
  const n = byteLen(trimSpace(line));
  if (n === 0) return 0.5;
  return Math.max(1.0, (n + 3) / 4.0);
}

/** Apply a policy to lines and scores (Go: Policy.Apply). */
export function applyPolicy(policy: Policy, linesIn: string[], scoresIn: number[]): { output: string; kept: number } {
  if (linesIn.length === 0) return { output: '', kept: 0 };
  if (linesIn.length !== scoresIn.length) return { output: linesIn.join('\n'), kept: linesIn.length };
  let lines = linesIn;
  let scores = scoresIn;
  const final = lines.length > 1 && lines[lines.length - 1] === '';
  if (final) {
    lines = lines.slice(0, -1);
    scores = scores.slice(0, -1);
  }
  const clean = scores.map((s) => {
    if (Number.isNaN(s) || s === -Infinity || s < 0) return 0;
    if (s === Infinity || s > 1) return 1;
    return s;
  });
  const n = lines.length;
  const blank = new Array<boolean>(n).fill(false);
  const indent = new Array<number>(n).fill(0);
  const section = new Array<number>(n).fill(-1);
  let open = -1;
  for (let i = 0; i < n; i++) {
    const lineNoCR = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
    const trimmed = trimSpace(lineNoCR);
    blank[i] = trimmed === '';
    indent[i] = indentOf(lineNoCR);
    section[i] = open;
    const tb = trimSpace(stripLineNumberInfo(lineNoCR).body);
    if (hasAnyPrefix(tb, SECTION_PREFIXES) || (byteLen(tb) < 120 && tb.startsWith('[') && tb.endsWith(']'))) {
      open = i;
    }
  }
  const shape = classifyShape(lines);
  const keep = selectLines(lines, clean, blank, indent, section, shape, policy);
  let out = renderLines(lines, keep, final);
  if (final) out += '\n';
  let kept = 0;
  for (const k of keep) if (k) kept++;
  return { output: out, kept };
}

function selectViterbi(
  lines: readonly string[],
  score: readonly number[],
  blank: readonly boolean[],
  order: readonly number[],
  shape: string,
  p: Policy,
): boolean[] {
  const n = score.length;
  const seed = new Array<boolean>(n).fill(false);
  if (n === 0) return seed;
  let lam = p.lambda;
  const mult = p.shapeScale[shape];
  if (mult !== undefined && mult > 0) lam *= mult;
  let maxP = 0;
  let sumP = 0;
  let nbCnt = 0;
  for (let i = 0; i < n; i++) {
    if (!blank[i]) {
      const pr = Math.min(1.0, Math.max(0.0, score[i]));
      if (pr > maxP) maxP = pr;
      sumP += pr;
      nbCnt++;
    }
  }
  const meanP = sumP / Math.max(1, nbCnt);
  if (p.meanScale !== 0 && meanP > 0) {
    lam *= Math.pow(Math.max(0.02, meanP) / 0.08, p.meanScale);
  }
  const alpha = p.probPower <= 0 ? 1.0 : p.probPower;
  const beta = p.tokenBeta === 0 ? 0.5 : p.tokenBeta;
  const markerTok = p.markerTokens <= 0 ? 5.5 : p.markerTokens;
  let mtEff = Math.pow(markerTok, beta);
  if (beta < 0) mtEff = 0.7;
  const mPen = lam * mtEff;
  let cohWeight = p.cohesion;
  const cap = 0.8 * lam;
  if (cohWeight > cap) cohWeight = cap;

  const pPow = new Array<number>(n).fill(0);
  const tokEff = new Array<number>(n).fill(0);
  const relDenom = Math.max(0.05, maxP);
  for (let i = 0; i < n; i++) {
    if (blank[i]) {
      pPow[i] = 0;
      tokEff[i] = beta < 0 ? 0.25 : Math.pow(0.5, beta);
      continue;
    }
    let pr = Math.min(1.0, Math.max(0.0, score[i]));
    if (p.relMix > 0) pr = (1.0 - p.relMix) * pr + p.relMix * (pr / relDenom);
    pPow[i] = alpha === 1.0 ? pr : Math.pow(pr, alpha);
    tokEff[i] = beta < 0 ? 1.0 : Math.pow(fastLineTokens(lines[i]), beta);
  }

  const dp0 = new Array<number>(n).fill(0);
  const dp1 = new Array<number>(n).fill(0);
  const back0 = new Array<number>(n).fill(0);
  const back1 = new Array<number>(n).fill(0);
  dp0[0] = -mPen;
  dp1[0] = pPow[0] - lam * tokEff[0];
  for (let i = 1; i < n; i++) {
    const from0 = dp0[i - 1];
    const from1 = dp1[i - 1] - mPen;
    if (from0 >= from1) {
      dp0[i] = from0;
      back0[i] = 0;
    } else {
      dp0[i] = from1;
      back0[i] = 1;
    }
    const gain = pPow[i] - lam * tokEff[i];
    const from0K = dp0[i - 1] + gain;
    const minP = Math.min(pPow[i], pPow[i - 1]);
    const from1K = dp1[i - 1] + gain + cohWeight * minP;
    if (from1K >= from0K) {
      dp1[i] = from1K;
      back1[i] = 1;
    } else {
      dp1[i] = from0K;
      back1[i] = 0;
    }
  }
  let st = dp1[n - 1] >= dp0[n - 1] ? 1 : 0;
  for (let i = n - 1; i >= 0; i--) {
    if (st === 1) {
      seed[i] = true;
      st = back1[i];
    } else {
      st = back0[i];
    }
  }
  for (let k = 0; k < p.topK && k < order.length; k++) seed[order[k]] = true;
  return seed;
}

function isLeadingTabularHeader(lines: readonly string[]): boolean {
  if (lines.length < 3) return false;
  const h = trimSpace(lines[0].endsWith('\r') ? lines[0].slice(0, -1) : lines[0]);
  if (h === '') return false;
  for (const sep of [',', '\t', '|']) {
    const cols = isDelimitedTableRow(h, sep);
    if (cols < 3) continue;
    const row1 = trimSpace(lines[1].endsWith('\r') ? lines[1].slice(0, -1) : lines[1]);
    if (isDelimitedTableRow(row1, sep) !== cols) continue;
    const parts = h.split(sep);
    let letterCols = 0;
    for (const part of parts) {
      const pp = trimSpace(part);
      if (pp !== '' && /[\p{L}]/u.test(pp)) letterCols++;
    }
    if (letterCols * 2 >= parts.length) return true;
  }
  return false;
}

function selectLines(
  lines: string[],
  score: readonly number[],
  blank: readonly boolean[],
  indent: readonly number[],
  section: readonly number[],
  shape: string,
  p: Policy,
): boolean[] {
  const n = score.length;
  const order: number[] = [];
  let totalMass = 0;
  for (let i = 0; i < n; i++) {
    if (!blank[i]) {
      order.push(i);
      totalMass += score[i];
    }
  }
  order.sort((a, b) => score[b] - score[a]);

  let seed: boolean[];
  if (p.lambda > 0) {
    seed = selectViterbi(lines, score, blank, order, shape, p);
  } else {
    seed = new Array<boolean>(n).fill(false);
    if (order.length > 0) {
      const best = score[order[0]];
      let cumMass = 0;
      const targetMass = p.mass * totalMass;
      let effAbs = p.absFloor;
      const mult = p.shapeScale[shape];
      if (mult !== undefined && mult > 0 && effAbs > 0) effAbs *= mult;
      for (let k = 0; k < order.length; k++) {
        const i = order[k];
        if (k < p.topK) {
          seed[i] = true;
        } else if (p.mass > 0) {
          const inMass = cumMass < targetMass;
          const aboveFloor = p.floor <= 0 || score[i] >= p.floor * best;
          const aboveAbs = effAbs <= 0 || score[i] >= effAbs;
          seed[i] = inMass && aboveFloor && aboveAbs;
        } else {
          const aboveRel = score[i] >= p.floor * best;
          const aboveAbs = effAbs <= 0 || score[i] >= effAbs;
          seed[i] = aboveRel && aboveAbs;
        }
        cumMass += score[i];
      }
    }
  }

  const keep = [...seed];
  if (p.keepHead > 0) {
    let keptH = 0;
    for (let i = 0; i < n && keptH < p.keepHead; i++) {
      if (!blank[i]) {
        keep[i] = true;
        keptH++;
      }
    }
  }
  if (p.keepTail > 0) {
    let keptT = 0;
    for (let i = n - 1; i >= 0 && keptT < p.keepTail; i--) {
      if (!blank[i]) {
        keep[i] = true;
        keptT++;
      }
    }
  }

  const headers = blockHeaders(indent, blank);
  const bestScore = order.length > 0 ? score[order[0]] : 0;
  let effHeaders = p.headers;
  let effCtx = p.context;
  let effPadShare = p.padMinShare;
  if (shape === 'code') {
    if (p.codeHeaders > effHeaders) effHeaders = p.codeHeaders;
    if (p.codeContext > effCtx) {
      effCtx = p.codeContext;
      effPadShare = p.codePadMinShare;
    }
  } else if (shape === 'structured' && effHeaders > 0 && effHeaders < 4) {
    effHeaders = 4;
  }

  for (let i = 0; i < n; i++) {
    if (!seed[i] || blank[i]) continue;
    if (effCtx > 0 && (effPadShare <= 0 || score[i] >= effPadShare * bestScore)) {
      for (let j = Math.max(0, i - effCtx); j <= Math.min(n - 1, i + effCtx); j++) keep[j] = true;
    }
    let h = headers[i];
    for (let k = 0; h >= 0 && k < effHeaders; k++) {
      keep[h] = true;
      h = headers[h];
    }
    if (effHeaders > 0 && section[i] >= 0) keep[section[i]] = true;
  }

  if (shape === 'structured' && isLeadingTabularHeader(lines)) keep[0] = true;

  if (shape === 'diff') {
    for (const hk of segmentDiffHunks(lines)) {
      let anyKept = false;
      for (let j = hk.start; j <= hk.end && j < n; j++) {
        if (keep[j]) {
          anyKept = true;
          break;
        }
      }
      if (anyKept) {
        if (hk.start >= 0 && hk.start < n) keep[hk.start] = true;
        if (hk.fileHdr >= 0 && hk.fileHdr < n) keep[hk.fileHdr] = true;
      }
    }
  }

  if (shape === 'log' || shape === 'diff' || shape === 'structured') {
    let pinned = 0;
    for (let i = 0; i < n; i++) {
      if (!blank[i] && matchesCriticalErrPin(lines[i])) {
        keep[i] = true;
        pinned++;
        if (pinned >= 64) break;
      }
    }
  }

  let effGap = p.gap;
  let effGapBytes = p.maxGapBytes;
  if (shape === 'code' && effGap > 0) {
    if (effGap < 2) effGap = 2;
    if (effGapBytes > 0 && effGapBytes < 120) effGapBytes = 120;
  }
  let last = -1;
  for (let i = 0; i < n; i++) {
    if (!keep[i]) continue;
    if (last >= 0 && i > last + 1) {
      let fill = true;
      for (let j = last + 1; j < i; j++) {
        if (!blank[j]) {
          fill = false;
          break;
        }
      }
      if (!fill && i - last - 1 <= effGap) {
        if (effGapBytes <= 0) {
          fill = true;
        } else {
          let gb = 0;
          for (let j = last + 1; j < i; j++) {
            const ln = lines[j];
            gb += byteLen(ln.endsWith('\r') ? ln.slice(0, -1) : ln) + 1;
          }
          fill = gb <= effGapBytes;
        }
      }
      if (fill) {
        for (let j = last + 1; j < i; j++) keep[j] = true;
      }
    }
    last = i;
  }
  return keep;
}

function marker(n: number): string {
  return n === 1 ? '… 1 line …' : `… ${n} lines …`;
}

function renderLines(lines: readonly string[], keep: readonly boolean[], final: boolean): string {
  const parts: string[] = [];
  let i = 0;
  while (i < lines.length) {
    if (keep[i]) {
      parts.push(lines[i]);
      i++;
      continue;
    }
    let j = i;
    while (j < lines.length && !keep[j]) j++;
    parts.push(marker(j - i));
    const runCRLF = lines[j - 1].endsWith('\r');
    if (runCRLF && (j < lines.length || final)) parts[parts.length - 1] += '\r';
    i = j;
  }
  return parts.join('\n');
}

// Go criticalErrPinRe mixes (?i) arms with case-sensitive (?-i:) arms; two
// patterns keep the same meaning on engines without inline modifiers.
const CRITICAL_ERR_PIN_CI_RE =
  /(?:\berror:|\blevel=(?:error|fatal|panic)\b|"level"\s*:\s*"(?:error|fatal|panic)"|\[(?:error|fatal|crit)\]|exception:|traceback\b|panic:|fatal:|\b(?:assertionerror|typeerror|syntaxerror|referenceerror|keyerror|valueerror|runtimeerror|attributeerror|importerror|modulenotfounderror|nullpointerexception)\b|\b(?:oomkilled|econnrefused|etimedout|sigsegv|segfault)\b|\bstatus[=:]\s*5\d\d\b|---\s+fail:|^\s*fail\t|^\s*failed\s+\S)/i;
const CRITICAL_ERR_PIN_CS_RE = /(?:\bERROR\s+\S|^\s*FAIL\s+\S)/;

/** Lines the selection always pins in log-like shapes (Go: criticalErrPinRe). */
export function matchesCriticalErrPin(s: string): boolean {
  return CRITICAL_ERR_PIN_CI_RE.test(s) || CRITICAL_ERR_PIN_CS_RE.test(s);
}

interface DiffHunk {
  start: number;
  end: number;
  name: string;
  isDiff: boolean;
  fileHdr: number;
}

/** Unified-diff hunks linked to their `diff --git` header (Go: segmentDiffHunks). */
export function segmentDiffHunks(lines: readonly string[]): DiffHunk[] {
  const units: DiffHunk[] = [];
  let curFile = -1;
  let curHunk = -1;
  for (let i = 0; i < lines.length; i++) {
    const tb = trimSpace(trimSuffixCR(lines[i]));
    if (tb.startsWith('diff --git ')) {
      if (curHunk >= 0) {
        units.push({ start: curHunk, end: i - 1, name: '', isDiff: true, fileHdr: curFile });
        curHunk = -1;
      }
      curFile = i;
      continue;
    }
    if (tb.startsWith('@@ ') || tb.startsWith('@@-')) {
      if (curHunk >= 0) units.push({ start: curHunk, end: i - 1, name: '', isDiff: true, fileHdr: curFile });
      curHunk = i;
    }
  }
  if (curHunk >= 0) units.push({ start: curHunk, end: lines.length - 1, name: '', isDiff: true, fileHdr: curFile });
  return units;
}
