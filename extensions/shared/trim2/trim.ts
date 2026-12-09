// Query-aware line selection ported from JuliusBrussee/caveman v5.1.0
// engine/trim2/trim.go (Apache-2.0): operating points, shape detection,
// refusal checks, Viterbi selection, semantic adjustments, unit pooling,
// and rendering with verified omission summaries.
import {
  byteLen,
  buildStage2RowsWithAux,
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
  lineFeaturesWithAux,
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
import { embeddedModel, forestProbability, forestRaw, type Forest } from './model.ts';
import {
  applyCodeUnitPooling,
  applyDiffUnitPooling,
  applyProseSectionPooling,
  extractDeclName,
  segmentDiffHunks,
} from './units.ts';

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
  /** Append verified summaries of omitted runs to the markers. Default false (Go: AnnotateOmitted). */
  annotateOmitted?: boolean;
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
  scores = refineScoresForSelection(lines, scores, query, shape);
  const applied = applyPolicy(policy, lines, scores, opts.annotateOmitted ?? false);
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

function refineScoresForSelection(lines: string[], scores: number[], query: string, shape: string): number[] {
  const n = lines.length;
  if (n === 0 || scores.length !== n) return scores;
  const blank = new Array<boolean>(n).fill(false);
  const indent = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    const noCR = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
    blank[i] = trimSpace(stripLineNumberInfo(noCR).body) === '';
    indent[i] = indentOf(noCR);
  }
  let refined = applySemanticAndDecoyAdjustments(lines, scores, blank, query, shape);
  switch (shape) {
    case 'code':
      refined = applyCodeUnitPooling(lines, refined, blank, indent, query);
      break;
    case 'diff':
      refined = applyDiffUnitPooling(lines, refined, blank, query);
      break;
    case 'prose':
      refined = applyProseSectionPooling(lines, refined, blank, query);
      break;
  }
  return refined;
}

/** Per-line keep probabilities from the embedded model; blank lines score 0. */
export function score(context: string, query: string): { lines: string[]; scores: number[] } {
  if (byteLen(context) > MAX_CONTEXT_BYTES) throw new Error('context over 8 MiB');
  if (lineCount(context) > MAX_CONTEXT_LINES) throw new Error('context over 200,000 lines');
  return scoreWith(embeddedModel(), context, query);
}

function scoreWith(m: Forest, context: string, query: string): { lines: string[]; scores: number[] } {
  if (!m.stage2) {
    const { lines, rows } = lineFeatures(context, query);
    const scores = lines.map((line, i) => (trimSpace(line) !== '' ? forestProbability(m, rows[i]) : 0));
    return { lines, scores };
  }
  const { lines, rows, aux } = lineFeaturesWithAux(context, query);
  const raw1 = lines.map((line, i) => (trimSpace(line) !== '' ? forestRaw(m, rows[i]) : 0));
  const rows2 = buildStage2RowsWithAux(lines, rows, raw1, aux);
  const scores = lines.map((line, i) => (trimSpace(line) !== '' ? forestProbability(m.stage2 as Forest, rows2[i]) : 0));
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

/** Payload shape label from up to 90 sampled non-blank lines (Go: ClassifyShape). */
export function classifyShape(lines: readonly string[]): Shape {
  const idxs = sampleShapeIndices(lines);
  if (idxs.length === 0) return 'prose';
  let sampled = 0;
  let diffHdrHits = 0;
  let diffHits = 0;
  let jsonHits = 0;
  let jsonElemHits = 0;
  let ndjsonHits = 0;
  let kvHits = 0;
  let grepHits = 0;
  let arrowGutterHits = 0;
  let numGutterHits = 0;
  let colonGutterHits = 0;
  let codeHits = 0;
  let strongCodeHits = 0;
  let mdHeadingHits = 0;
  let mdSubHeadHits = 0;
  let mdFlagHits = 0;
  let errHits = 0;
  let noiseHits = 0;
  let tsHits = 0;
  let traceHits = 0;
  let testRunnerHits = 0;
  let totalLen = 0;
  const csvCols = new Map<number, number>();
  const tsvCols = new Map<number, number>();
  const pipeCols = new Map<number, number>();
  let prevColonLineNum = -1;
  let colonJumpHits = 0;
  const tmpls = new Set<string>();
  const bump = (m: Map<number, number>, c: number): void => {
    m.set(c, (m.get(c) ?? 0) + 1);
  };
  for (const idx of idxs) {
    const line = lines[idx].endsWith('\r') ? lines[idx].slice(0, -1) : lines[idx];
    const t = trimSpace(line);
    if (t === '') continue;
    sampled++;
    totalLen += byteLen(t);
    const det = stripLineNumberDetailed(line);
    const body = det.body;
    const tb = trimSpace(body);
    const bo = tb.toLowerCase();
    if (det.isArrow) arrowGutterHits++;
    if (det.hasGutter) {
      numGutterHits++;
      if (!det.isArrow) {
        const colonIdx = t.indexOf(':');
        if (colonIdx > 0 && colonIdx <= 7) {
          let allDig = true;
          let num = 0;
          for (let k = 0; k < colonIdx; k++) {
            const ch = t[k];
            if (ch < '0' || ch > '9') {
              allDig = false;
              break;
            }
            num = num * 10 + (ch.charCodeAt(0) - 48);
          }
          if (allDig) {
            colonGutterHits++;
            if (prevColonLineNum >= 0 && num - prevColonLineNum > 1) colonJumpHits++;
            prevColonLineNum = num;
          }
        }
      }
    }
    if (
      bo.startsWith('diff --git') ||
      bo.startsWith('@@ ') ||
      bo.startsWith('@@-') ||
      bo.startsWith('+++ ') ||
      bo.startsWith('--- a/')
    ) {
      diffHdrHits++;
      diffHits++;
    } else if (
      (bo.startsWith('+') && !bo.startsWith('+++')) ||
      (bo.startsWith('-') && !bo.startsWith('---') && !bo.startsWith('- ') && !bo.startsWith('--'))
    ) {
      diffHits++;
    }
    if (bo.startsWith('--') && bo.length > 2 && bo[2] >= 'a' && bo[2] <= 'z') mdFlagHits++;
    if (tb.startsWith('{') && tb.endsWith('}') && tb.includes('":')) ndjsonHits++;
    if (bo.startsWith('"') && bo.includes('":')) {
      jsonHits++;
    } else if (
      (bo.startsWith('"') && (bo.endsWith('",') || bo.endsWith('"'))) ||
      bo === '[' ||
      bo === ']' ||
      bo === '{' ||
      bo === '}' ||
      bo === '},'
    ) {
      jsonElemHits++;
    }
    if (isTimestampLogLine(tb)) tsHits++;
    if (
      bo.startsWith('traceback (most recent call last)') ||
      bo.startsWith('goroutine ') ||
      (bo.startsWith('panic:') && !bo.includes('(')) ||
      (bo.includes('file "') && bo.includes(', line '))
    ) {
      traceHits++;
    }
    if (
      bo.startsWith('=== run') ||
      bo.startsWith('--- pass:') ||
      bo.startsWith('--- fail:') ||
      bo.startsWith('=== test session starts') ||
      bo.startsWith('failed ') ||
      bo.startsWith('fail\t')
    ) {
      testRunnerHits++;
    }
    if (isKeyValue(bo) && !isTimestampLogLine(tb)) kvHits++;
    if (hasPathLine(tb)) grepHits++;
    const isMDHead =
      tb.startsWith('#') &&
      tb.replace(/^#+/, '').startsWith(' ') &&
      !bo.startsWith('#include') &&
      !bo.startsWith('#!/');
    if (isMDHead) {
      mdHeadingHits++;
      if (tb.startsWith('##')) mdSubHeadHits++;
    }
    const isPyAssign = bo.includes(' = ') && !bo.startsWith('"');
    const isCodeLine =
      hasAnyPrefix(bo, SIG_WORDS) ||
      isReturnControl(bo) ||
      isImportDecl(bo) ||
      isClosingPunct(bo) ||
      (isCommentLine(bo) && !isMDHead) ||
      hasAnyPrefix(bo, CODE_EXTRA_PREFIXES) ||
      ((bo.includes('{') || bo.includes('}') || bo.includes(';')) &&
        ndjsonHits === 0 &&
        !bo.startsWith('"') &&
        !tb.startsWith('{')) ||
      isPyAssign ||
      body.startsWith('\t');
    if (isCodeLine) codeHits++;
    if (
      hasAnyPrefix(bo, SIG_WORDS) ||
      isReturnControl(bo) ||
      isImportDecl(bo) ||
      hasAnyPrefix(bo, CODE_EXTRA_PREFIXES) ||
      isClosingPunct(bo)
    ) {
      strongCodeHits++;
    }
    if (containsAny(bo, ERROR_WORDS)) errHits++;
    if (isNoiseLogLine(tb, bo, bo) || LOGFMT_LEVEL_RE.test(tb)) noiseHits++;
    const csvC = isDelimitedTableRow(tb, ',');
    if (csvC >= 3) bump(csvCols, csvC);
    const tsvC = isDelimitedTableRow(tb, '\t');
    if (tsvC >= 3) bump(tsvCols, tsvC);
    const pipeC = isDelimitedTableRow(tb, '|');
    if (pipeC >= 3) bump(pipeCols, pipeC);
    tmpls.add(template(tb));
  }
  if (sampled === 0) return 'prose';
  const f = sampled;
  if (diffHdrHits >= 2 || (diffHdrHits >= 1 && diffHits / f >= 0.04) || (diffHits / f >= 0.14 && mdFlagHits === 0)) {
    return 'diff';
  }
  if (traceHits >= 2 || testRunnerHits >= 2) return 'log';
  if (
    sampled >= 6 &&
    (tsHits / f >= 0.25 ||
      ndjsonHits / f >= 0.35 ||
      (noiseHits / f >= 0.18 && strongCodeHits / f < 0.15 && mdHeadingHits === 0 && mdFlagHits === 0))
  ) {
    return 'log';
  }
  const maxMode = (m: Map<number, number>): number => {
    let best = 0;
    for (const cnt of m.values()) best = Math.max(best, cnt);
    return best;
  };
  if (
    sampled >= 5 &&
    (maxMode(csvCols) / f >= 0.55 || maxMode(tsvCols) / f >= 0.55 || maxMode(pipeCols) / f >= 0.55) &&
    strongCodeHits / f < 0.15
  ) {
    return 'structured';
  }
  if ((grepHits / f >= 0.25 && strongCodeHits / f < 0.15) || (colonGutterHits / f >= 0.4 && colonJumpHits >= 3)) {
    return 'grep';
  }
  if (
    jsonHits / f >= 0.2 ||
    (sampled >= 6 && (jsonHits + jsonElemHits) / f >= 0.65) ||
    (sampled >= 6 &&
      kvHits / f >= 0.45 &&
      mdSubHeadHits < 2 &&
      strongCodeHits / f < 0.12 &&
      codeHits / f < 0.2 &&
      noiseHits / f < 0.1)
  ) {
    return 'structured';
  }
  if (
    (mdSubHeadHits >= 2 && strongCodeHits / f < 0.12) ||
    (mdHeadingHits >= 1 && strongCodeHits / f < 0.15 && numGutterHits / f < 0.3) ||
    (mdHeadingHits >= 2 && strongCodeHits / f < 0.08 && codeHits / f < 0.15)
  ) {
    return 'prose';
  }
  if (arrowGutterHits / f >= 0.3) return 'code';
  if (
    strongCodeHits / f >= 0.16 ||
    (codeHits / f >= 0.24 && noiseHits / f < 0.18) ||
    (strongCodeHits >= 2 && lines[idxs[0]].includes('"""'))
  ) {
    return 'code';
  }
  if (numGutterHits / f >= 0.3 && arrowGutterHits / f < 0.1) return 'grep';
  const tmplRatio = tmpls.size / f;
  if (sampled >= 8 && (tmplRatio <= 0.55 || errHits / f >= 0.08)) return 'log';
  if (totalLen / f < 90 && tmplRatio <= 0.72 && mdFlagHits === 0) return 'log';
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
export function applyPolicy(
  policy: Policy,
  linesIn: string[],
  scoresIn: number[],
  annotate = false,
): { output: string; kept: number } {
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
  let out = renderLines(lines, keep, final, shape, annotate);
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

function renderLines(
  lines: readonly string[],
  keep: readonly boolean[],
  final: boolean,
  shape: string,
  annotate: boolean,
): string {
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
    parts.push(formatOmittedMarker(lines, i, j, shape, annotate));
    const runCRLF = lines[j - 1].endsWith('\r');
    if (runCRLF && (j < lines.length || final)) parts[parts.length - 1] += '\r';
    i = j;
  }
  return parts.join('\n');
}
interface ConceptCluster {
  queryTerms: readonly string[];
  codeTerms: readonly string[];
}

const CONCEPT_CLUSTERS: readonly ConceptCluster[] = [
  {
    queryTerms: ['hang', 'hangs', 'hanging', 'deadlock', 'freeze', 'frozen', 'stuck', 'forever', 'block', 'blocking'],
    codeTerms: ['mutex', 'rwmutex', '.lock(', '.rlock(', '.unlock(', 'waitgroup', 'deadlock', 'timeout', 'chan '],
  },
  {
    queryTerms: ['off-by-one', 'bounds', 'index', 'range', 'pagination', 'paginate', 'pages', 'paging', 'slice'],
    codeTerms: ['<=', 'len(', 'cap(', 'offset', 'limit', 'paginate', 'slice', 'start', 'stop'],
  },
  {
    queryTerms: ['retry', 'retries', '4xx', '429', 'raw', 'fallback', 'pin', 'pinned'],
    codeTerms: ['rawpin', 'retry-after', '429', 'statuscode', 'retry', 'pinraw', 'rawretry'],
  },
  {
    queryTerms: [
      'economics',
      'formula',
      'cost',
      'breakeven',
      'break-even',
      'pricing',
      'charge',
      'overcharge',
      'billing',
    ],
    codeTerms: [
      'writemult',
      'readmult',
      'rewritepen',
      'perturnbenefit',
      'rewritedelta',
      'multiplier',
      'discount',
      'rate',
      'cost',
    ],
  },
  {
    queryTerms: ['auth', 'login', 'authenticate', 'permission', 'forbidden', 'unauthorized', 'signature', 'webhook'],
    codeTerms: ['jwt', 'token', 'bearer', 'hmac', 'verify', 'credentials', 'session', 'oauth', 'isadmin', 'hasrole'],
  },
  {
    queryTerms: ['waste', 'blob', 'base64', 'hex', 'long', 'path', 'paths'],
    codeTerms: ['iswasteline', 'wastesubstrings', 'b64run', 'hexrun', 'fkwaste'],
  },
  {
    queryTerms: ['crash', 'crashed', 'restart', 'oom', 'memory', 'killed', 'segfault'],
    codeTerms: [
      'oomkilled',
      'exitcode=137',
      'sigsegv',
      'panic:',
      'fatal:',
      'keyerror:',
      'runtimeerror:',
      'nil pointer',
    ],
  },
  {
    queryTerms: ['tls', 'ssl', 'cert', 'certificate', 'https', 'handshake'],
    codeTerms: ['x509', 'handshake', 'tls', 'cert', 'cabundle', 'rootca', 'expired', 'ssl_mode'],
  },
  {
    queryTerms: ['cache', 'bust', 'poison', 'stale', 'leak', 'prefix'],
    codeTerms: ['prefixcache', 'cachescope', 'lookupreplacement', 'rememberreplacement', 'rawdecisionhandle', 'ttl'],
  },
  {
    queryTerms: ['refund', 'proration', 'prorated', 'credit', 'cancel', 'cancellation'],
    codeTerms: ['refund', 'credit_note', 'prorat', 'reversetransaction', 'chargeback'],
  },
  {
    queryTerms: [
      'aria',
      'modal',
      'dialog',
      'a11y',
      'accessibility',
      'escape',
      'focus',
      'contrast',
      'dark-mode',
      'dark mode',
    ],
    codeTerms: ['role=', 'aria-', 'keydown', 'escape', 'dark:text-', 'dark:bg-', 'tabindex', 'onclose'],
  },
  {
    queryTerms: ['z-index', 'overlap', 'stacking', 'sticky', 'backdrop', 'layer'],
    codeTerms: ['z-index', '--z-', 'position: sticky', 'position: fixed', 'backdrop'],
  },
  {
    queryTerms: ['rls', 'row level', 'row-level', 'tenant', 'with check', 'policy'],
    codeTerms: ['create policy', 'with check', 'current_setting', 'row level security', 'tenant_id'],
  },
  {
    queryTerms: ['readiness', 'liveness', 'probe', 'unhealthy', 'containerport', 'connection refused'],
    codeTerms: ['readinessprobe', 'livenessprobe', 'containerport', 'httpget', 'connection refused'],
  },
  {
    queryTerms: ['rate limit', 'ratelimit', 'sliding', 'burst', 'throttle', '429'],
    codeTerms: ['ratelimit', 'windowms', 'timestamps', 'burst', '429', 'bucket'],
  },
];

const ECHO_DECOY_RE = /(?:[?&](?:q|query|search|term|prompt)=|\b(?:query|search|prompt)\s*=\s*["'][^"']{12,})/i;
// Go criticalErrPinRe mixes (?i) arms with case-sensitive (?-i:) arms; two
// patterns keep the same meaning on engines without inline modifiers.
const CRITICAL_ERR_PIN_CI_RE =
  /(?:\berror:|\blevel=(?:error|fatal|panic)\b|"level"\s*:\s*"(?:error|fatal|panic)"|\[(?:error|fatal|crit)\]|exception:|traceback\b|panic:|fatal:|\b(?:assertionerror|typeerror|syntaxerror|referenceerror|keyerror|valueerror|runtimeerror|attributeerror|importerror|modulenotfounderror|nullpointerexception)\b|\b(?:oomkilled|econnrefused|etimedout|sigsegv|segfault)\b|\bstatus[=:]\s*5\d\d\b|---\s+fail:|^\s*fail\t|^\s*failed\s+\S)/i;
const CRITICAL_ERR_PIN_CS_RE = /(?:\bERROR\s+\S|^\s*FAIL\s+\S)/;

/** Lines the selection always pins in log-like shapes (Go: criticalErrPinRe). */
export function matchesCriticalErrPin(s: string): boolean {
  return CRITICAL_ERR_PIN_CI_RE.test(s) || CRITICAL_ERR_PIN_CS_RE.test(s);
}

/** Refine stage-2 probabilities: concept boosts, echo dampening, WARN floors. */
export function applySemanticAndDecoyAdjustments(
  lines: readonly string[],
  scores: readonly number[],
  blank: readonly boolean[],
  query: string,
  shape: string,
): number[] {
  const n = lines.length;
  if (n === 0) return [...scores];
  const out = [...scores];
  const qLower = query.toLowerCase();

  const activeCodeTerms: string[] = [];
  const seenTerm = new Set<string>();
  for (const cl of CONCEPT_CLUSTERS) {
    let matched = false;
    for (const qt of cl.queryTerms) {
      if (qLower.includes(qt)) {
        matched = true;
        break;
      }
    }
    if (!matched) continue;
    for (const ct of cl.codeTerms) {
      if (!seenTerm.has(ct)) {
        seenTerm.add(ct);
        activeCodeTerms.push(ct);
      }
    }
  }

  const tmplCnt = new Map<string, number>();
  const tmplOf = new Array<string>(n).fill('');
  if (shape === 'log' || shape === 'prose') {
    for (let i = 0; i < n; i++) {
      if (blank[i]) continue;
      const body = stripLineNumberInfo(trimSuffixCR(lines[i])).body;
      const tk = template(trimSpace(body));
      tmplOf[i] = tk;
      tmplCnt.set(tk, (tmplCnt.get(tk) ?? 0) + 1);
    }
  }

  let echoDecoyCount = 0;
  const isEchoDecoy = new Array<boolean>(n).fill(false);
  if (shape === 'log') {
    for (let i = 0; i < n; i++) {
      if (blank[i]) continue;
      const ln = lines[i];
      const low = ln.toLowerCase();
      if (
        ECHO_DECOY_RE.test(ln) &&
        (tmplCnt.get(tmplOf[i]) ?? 0) >= 3 &&
        !matchesCriticalErrPin(ln) &&
        !low.includes(' warn') &&
        !low.includes('level=warn') &&
        !low.includes('[warn]')
      ) {
        isEchoDecoy[i] = true;
        echoDecoyCount++;
      }
    }
  }

  for (let i = 0; i < n; i++) {
    if (blank[i]) continue;
    const low = trimSuffixCR(lines[i]).toLowerCase();
    if (echoDecoyCount >= 3 && isEchoDecoy[i]) {
      out[i] *= 0.12;
      continue;
    }
    if (shape === 'log' && (tmplCnt.get(tmplOf[i]) ?? 0) <= 2 && n >= 30) {
      const isWarn =
        low.includes(' warn ') ||
        low.includes('level=warn') ||
        low.includes('[warn]') ||
        low.includes('"level":"warn"');
      if (isWarn) {
        const floor = echoDecoyCount >= 3 ? 0.65 : 0.35;
        if (out[i] < floor) out[i] = floor;
      }
    }
    if (activeCodeTerms.length > 0 && (shape === 'code' || shape === 'diff' || shape === 'log')) {
      let hits = 0;
      for (const ct of activeCodeTerms) {
        if (low.includes(ct)) hits++;
      }
      if (hits > 0) {
        const boost = Math.min(0.32, 0.14 + 0.09 * (hits - 1));
        if (shape === 'code' || shape === 'diff') {
          out[i] = Math.min(0.95, out[i] + boost);
        } else {
          out[i] = Math.min(0.95, out[i] + 0.5 * boost);
        }
      }
    }
  }
  return out;
}
const ANN_ZERO_ERR_RE = /\b0\s+(?:errors?|warnings?|failures?|failed)\b/gi;
const ANN_ERR_WORD_RE =
  /(?:\blevel=(?:error|fatal|panic)\b|"level"\s*:\s*"(?:error|fatal|panic)"|\[(?:error|fatal|crit)\]|\b(?:error|fatal|panic|exception|traceback|failed|failure)\b|\bstatus[=:]\s*5\d\d\b)/i;
const ANN_WARN_WORD_RE = /(?:\blevel=warn(?:ing)?\b|"level"\s*:\s*"warn(?:ing)?"|\[warn(?:ing)?\]|\bwarn(?:ing)?\b)/i;
const ANN_LOGFMT_KV_RE = /\b(level|status|svc)=([^\s,"}]+)/g;
const ANN_JSON_KV_RE = /"(level|status|svc)"\s*:\s*"?([^",\s}]+)"?/g;
const ANN_YAML_KEY_RE = /^([A-Za-z0-9_.-]+):\s*(.*)$/;
const ANN_YAML_NAME_RE = /^-\s+name:\s*([A-Za-z0-9_./-]+)/;

function bodyOf(line: string): string {
  return stripLineNumberInfo(trimSuffixCR(line)).body;
}

/** Bare marker by default; verified summary appended when annotate is on. */
export function formatOmittedMarker(
  lines: readonly string[],
  start: number,
  end: number,
  shape: string,
  annotate: boolean,
): string {
  const n = end - start;
  if (!annotate || n < 3) return marker(n);
  const summary = summarizeOmittedRun(lines.slice(start, end), shape);
  if (summary === '') return marker(n);
  let s = summary;
  if (byteLen(s) > 120) s = new TextDecoder().decode(new TextEncoder().encode(s).subarray(0, 117)) + '...';
  return n === 1 ? `… 1 line (${s}) …` : `… ${n} lines (${s}) …`;
}

function marker(n: number): string {
  return n === 1 ? '… 1 line …' : `… ${n} lines …`;
}

function summarizeOmittedRun(run: readonly string[], shape: string): string {
  switch (shape) {
    case 'log':
      return summarizeOmittedLog(run);
    case 'code':
      return summarizeOmittedCode(run);
    case 'diff':
      return summarizeOmittedDiff(run);
    case 'prose':
      return summarizeOmittedProse(run);
    case 'structured':
      return summarizeOmittedStructured(run);
    case 'grep':
      return summarizeOmittedGrep(run);
    default:
      return '';
  }
}

function summarizeOmittedLog(run: readonly string[]): string {
  let nonBlank = 0;
  let errCnt = 0;
  let warnCnt = 0;
  let infoCnt = 0;
  let passCnt = 0;
  let status200Cnt = 0;
  const kvConst = new Map<string, string>();
  const kvVary = new Set<string>();
  const kvSeen = new Map<string, number>();
  const kvOrder = ['level', 'status', 'svc'];

  for (const raw of run) {
    const ln = trimSpace(bodyOf(raw));
    if (ln === '') continue;
    nonBlank++;
    const cleaned = ln.replace(ANN_ZERO_ERR_RE, '');
    const isErr = matchesCriticalErrPin(cleaned) || ANN_ERR_WORD_RE.test(cleaned);
    const isWarn = !isErr && ANN_WARN_WORD_RE.test(cleaned);
    if (isErr) errCnt++;
    else if (isWarn) warnCnt++;
    const low = ln.toLowerCase();
    if (
      low.includes(' info ') ||
      low.includes('[info]') ||
      low.includes('level=info') ||
      low.includes('"level":"info"') ||
      low.includes(' normal ')
    ) {
      infoCnt++;
    }
    if (
      ln.startsWith('PASS ') ||
      ln.includes(' PASSED ') ||
      low.includes('0 errors') ||
      low.includes('cached') ||
      low.includes('... ok')
    ) {
      passCnt++;
    }
    if (low.includes('status=200') || low.includes('"status":200')) status200Cnt++;
    const found = new Map<string, string>();
    for (const m of ln.matchAll(ANN_LOGFMT_KV_RE)) found.set(m[1], m[2].toLowerCase());
    if (found.size === 0 && ln.startsWith('{')) {
      for (const m of ln.matchAll(ANN_JSON_KV_RE)) found.set(m[1], m[2].toLowerCase());
    }
    for (const k of kvOrder) {
      const v = found.get(k);
      if (v === undefined) continue;
      kvSeen.set(k, (kvSeen.get(k) ?? 0) + 1);
      const prev = kvConst.get(k);
      if (prev === undefined) kvConst.set(k, v);
      else if (prev !== v) kvVary.add(k);
    }
  }
  if (nonBlank === 0) return '';
  if (errCnt > 0 || warnCnt > 0) {
    const parts: string[] = [];
    if (errCnt > 0) parts.push(`${errCnt} error/fail`);
    if (warnCnt > 0) parts.push(`${warnCnt} warn`);
    return parts.join(', ');
  }
  const constFacts: string[] = [];
  for (const k of kvOrder) {
    if (!kvVary.has(k) && kvSeen.get(k) === nonBlank && (kvConst.get(k) ?? '') !== '') {
      constFacts.push(`${k}=${kvConst.get(k)}`);
    }
  }
  if (constFacts.length > 0) return `verified: 0 errors/warnings; all ${constFacts.join(' ')}`;
  if (infoCnt === nonBlank && status200Cnt === nonBlank) return 'verified: 0 errors/warnings; all INFO status=200';
  if (infoCnt === nonBlank) return 'verified: 0 errors/warnings; all INFO/Normal';
  if (passCnt === nonBlank) return 'verified: 0 errors/warnings; all PASS/ok/cached';
  if (infoCnt + passCnt === nonBlank) return 'verified: 0 errors/warnings; all INFO/PASS/ok';
  return 'verified: 0 errors/warnings';
}

function summarizeOmittedCode(run: readonly string[]): string {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const raw of run) {
    if (indentOf(trimSuffixCR(raw)) > 4) continue;
    const tb = trimSpace(bodyOf(raw));
    if (tb === '') continue;
    const decl = extractDeclName(tb);
    if (decl.ok && decl.name !== '' && !seen.has(decl.name)) {
      seen.add(decl.name);
      names.push(decl.name);
    }
  }
  if (names.length === 0) return '';
  return compactNameList('decls', names);
}

function summarizeOmittedDiff(run: readonly string[]): string {
  const files: string[] = [];
  const seen = new Set<string>();
  for (const raw of run) {
    const tb = trimSpace(bodyOf(raw));
    if (tb.startsWith('diff --git a/')) {
      const rest = tb.slice('diff --git a/'.length);
      const sp = rest.indexOf(' ');
      if (sp > 0) {
        const file = rest.slice(0, sp);
        if (!seen.has(file)) {
          seen.add(file);
          files.push(file);
        }
      }
    }
  }
  if (files.length === 0) return '';
  return compactNameList('files', files);
}

function summarizeOmittedProse(run: readonly string[]): string {
  const headings: string[] = [];
  const seen = new Set<string>();
  for (const raw of run) {
    const tb = trimSpace(bodyOf(raw));
    if (tb.startsWith('#') && tb.replace(/^#+/, '').startsWith(' ')) {
      let h = trimSpace(tb.replace(/^#+/, ''));
      if (byteLen(h) > 36) h = new TextDecoder().decode(new TextEncoder().encode(h).subarray(0, 33)) + '...';
      if (h !== '' && !seen.has(h)) {
        seen.add(h);
        headings.push(h);
      }
    }
  }
  if (headings.length === 0) return '';
  return compactNameList('sections', headings);
}

function summarizeOmittedStructured(run: readonly string[]): string {
  const items: string[] = [];
  const seen = new Set<string>();
  for (const raw of run) {
    const ind = indentOf(trimSuffixCR(raw));
    const tb = trimSpace(bodyOf(raw));
    if (tb === '') continue;
    const nameMatch = tb.match(ANN_YAML_NAME_RE);
    if (nameMatch) {
      if (!seen.has(nameMatch[1])) {
        seen.add(nameMatch[1]);
        items.push(nameMatch[1]);
      }
      continue;
    }
    if (ind <= 2) {
      const keyMatch = tb.match(ANN_YAML_KEY_RE);
      if (keyMatch && !seen.has(keyMatch[1])) {
        seen.add(keyMatch[1]);
        items.push(keyMatch[1]);
      }
    }
  }
  if (items.length === 0) return '';
  return compactNameList('keys', items);
}

function summarizeOmittedGrep(run: readonly string[]): string {
  let matches = 0;
  const files: string[] = [];
  const seen = new Set<string>();
  for (const raw of run) {
    const tb = trimSpace(bodyOf(raw));
    if (tb === '') continue;
    matches++;
    const c = tb.indexOf(':');
    if (c > 0 && c < 120) {
      const file = tb.slice(0, c);
      if ((file.includes('/') || file.includes('.')) && !seen.has(file)) {
        seen.add(file);
        files.push(file);
      }
    }
  }
  if (matches === 0 || files.length === 0) return '';
  return `${matches} matches in ${compactNameList('files', files)}`;
}

function digitStrippedStem(s: string): string {
  let out = '';
  for (const r of s) out += r >= '0' && r <= '9' ? '#' : r;
  return out;
}

/** Bounded name list; numbered families of 3+ collapse into first..last ranges. */
function compactNameList(kind: string, names: readonly string[]): string {
  if (names.length === 0) return '';
  const parts: string[] = [];
  for (let i = 0; i < names.length;) {
    const stem = digitStrippedStem(names[i]);
    let j = i + 1;
    if (stem.includes('#')) {
      while (j < names.length && digitStrippedStem(names[j]) === stem) j++;
    }
    if (j - i >= 3) {
      parts.push(`${names[i]}..${names[j - 1]} (${j - i})`);
    } else {
      for (let k = i; k < j; k++) parts.push(names[k]);
    }
    i = j;
  }
  const maxShow = 4;
  if (parts.length > maxShow) {
    return `${names.length} ${kind}: ${parts.slice(0, maxShow).join(', ')}, +${parts.length - maxShow} more`;
  }
  return `${names.length} ${kind}: ${parts.join(', ')}`;
}
