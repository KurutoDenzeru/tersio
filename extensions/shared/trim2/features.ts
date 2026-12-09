// Stage-1 per-line features, ported from JuliusBrussee/caveman v5.1.0
// engine/trim2/features.go (Apache-2.0). Column order must match the
// embedded model exactly; FEATURE_NAMES lives in feature-names.ts and the
// index constants below follow the same order.

import { goExp } from './model.ts';

const F = {
  bm25: 0,
  bm25Norm: 1,
  bm25Rank: 2,
  bm25WinSum: 3,
  coverWinSum: 4,
  bm25TailNorm: 5,
  cover: 6,
  coverIdf: 7,
  coverN: 8,
  coverMaxidf: 9,
  coverRank: 10,
  coverTail: 11,
  compoundHits: 12,
  compoundMaxlen: 13,
  bigramHits: 14,
  trigramHits: 15,
  idfMean: 16,
  idfMax: 17,
  uniqFrac: 18,
  kError: 19,
  kTest: 20,
  kPath: 21,
  kPathline: 22,
  kHeading: 23,
  kDiff: 24,
  kSection: 25,
  kSignature: 26,
  kJsonkey: 27,
  kSeparator: 28,
  kFrame: 29,
  kKv: 30,
  kBullet: 31,
  dup: 32,
  tmpl: 33,
  tmplFirst: 34,
  posRel: 35,
  posHead: 36,
  posTail: 37,
  nLines: 38,
  ctxChars: 39,
  lenChars: 40,
  lenWords: 41,
  alnumFrac: 42,
  upperFrac: 43,
  digitFrac: 44,
  indent: 45,
  indentDelta: 46,
  blockStart: 47,
  headerDist: 48,
  headerBm25: 49,
  headerCover: 50,
  nbBm25Max: 51,
  nbBm25Mean: 52,
  nbCoverMax: 53,
  nbCompoundMax: 54,
  prevBm25: 55,
  nextBm25: 56,
  prevBlank: 57,
  nextBlank: 58,
  qWords: 59,
  qTerms: 60,
  qFound: 61,
  ctxBm25Max: 62,
  paraCoverMax: 63,
  secCover: 64,
  prfCover: 65,
  prfCompound: 66,
  ctxDupFrac: 67,
  ctxTmplRatio: 68,
  ctxCodeFrac: 69,
  ctxDiffFrac: 70,
  ctxJsonFrac: 71,
  ctxErrorFrac: 72,
  ctxHasGutter: 73,
  ctxMeanLen: 74,
  ctxBm25Std: 75,
  ctxBm25Gini: 76,
  ctxCoverMax: 77,
  ctxLenRatio: 78,
  kDiffAdd: 79,
  kDiffDel: 80,
  kReturnCtrl: 81,
  kImportDecl: 82,
  kComment: 83,
  kNoiseLog: 84,
  kClosePunct: 85,
  kUrlSha: 86,
  kNumOutlier: 87,
  kAnsiCtrl: 88,
  tmplRarity: 89,
  tmplLast: 90,
  dupFirst: 91,
  tmplRunLen: 92,
  bm25Zscore: 93,
  coverZscore: 94,
  tailCompoundHits: 95,
  exactCaseHits: 96,
  pathBasenameHit: 97,
  identDensity: 98,
  rareTermCnt: 99,
  linePunctFrac: 100,
  distToError: 101,
  distToTopBm25: 102,
  distToDiffChg: 103,
  blockBm25Max: 104,
  blockErrorAny: 105,
  secBm25Max: 106,
  nb5Bm25Mean: 107,
  nb5ErrorCnt: 108,
  prfErrorCover: 109,
  prfBm25Cover: 110,
  subBm25: 111,
  subBm25Norm: 112,
  subBm25Rank: 113,
  subBm25Zscore: 114,
  subBm25TailNorm: 115,
  subHeaderBm25: 116,
  subNbBm25Max: 117,
  subBlockBm25Max: 118,
  lineByteShare: 119,
  blockSizeRel: 120,
  secSizeRel: 121,
  posInBlock: 122,
  posInSec: 123,
  indentDepth: 124,
  hasQueryPathDir: 125,
  qTrigramSim: 126,
  ctxSubBm25Gini: 127,
  qWitnessSum: 128,
  qWitnessMax: 129,
  kWaste: 130,
  kCtrlGuard: 131,
  kTsLog: 132,
  ctxGrepFrac: 133,
} as const;

const NEIGHBOUR_SPAN = 3;
const WIDE_SPAN = 5;
const COMPOUND_SPAN = 5;
const MAX_COMPOUNDS = 64;
const MAX_QUERY_BYTES = 8 << 10;

export interface Stage2Aux {
  lineTerms: Int32Array[];
  df: Int32Array;
  idf: number[];
  inQuery: boolean[];
  tmplKeys: string[];
  secID: number[];
  headers: number[];
  blank: boolean[];
}

interface TermTF {
  id: number;
  tf: number;
}
// BM25 scoring ported from JuliusBrussee/caveman v5.1.0 engine/trim2/bm25.go
// (Apache-2.0). Tokenization, stopwords, and the fixed sorted term order
// are part of the model contract: float addition is not associative and
// callers break score ties with exact equality.

export const BM25_K1 = 1.5;
export const BM25_B = 0.75;
const STOPWORDS: Record<string, true> = {};
for (const w of 'a an and are as at be by for from how in is it of on or that the this to was what when where which who why with'.split(
  ' ',
)) {
  STOPWORDS[w] = true;
}

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
/** CJK script check (Go: isCJK over unicode.Han/Hiragana/Katakana/Hangul). */
export function isCJK(r: string): boolean {
  return CJK_RE.test(r);
}
const WORD_RE = /[\p{L}\p{Nd}_]/u;

/** UTF-8 byte length (Go len(s)); avoids an encoder allocation per token. */
export function byteLen(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c < 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/** Go string order is bytewise over UTF-8. */
function bytewiseCompare(a: string, b: string): number {
  const ba = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  const n = Math.min(ba.length, bb.length);
  for (let i = 0; i < n; i++) {
    if (ba[i] !== bb[i]) return ba[i] - bb[i];
  }
  return ba.length - bb.length;
}

/** Term frequencies over lowercase letter/digit/underscore runs, CJK bigrams. */
export function bm25TermFreq(text: string): Map<string, number> {
  const freq = new Map<string, number>();
  let current = '';
  let cjkRun: string[] = [];
  const flush = (): void => {
    if (byteLen(current) >= 2 && STOPWORDS[current] !== true) {
      freq.set(current, (freq.get(current) ?? 0) + 1);
    }
    current = '';
  };
  const flushCJK = (): void => {
    if (cjkRun.length === 0) return;
    if (cjkRun.length === 1) {
      cjkRun = [];
      return;
    }
    for (let i = 0; i + 1 < cjkRun.length; i++) {
      const bigram = cjkRun[i] + cjkRun[i + 1];
      freq.set(bigram, (freq.get(bigram) ?? 0) + 1);
    }
    cjkRun = [];
  };
  for (const r of text.toLowerCase()) {
    if (CJK_RE.test(r)) {
      flush();
      cjkRun.push(r);
    } else if (WORD_RE.test(r)) {
      flushCJK();
      current += r;
    } else {
      flush();
      flushCJK();
    }
  }
  flush();
  flushCJK();
  return freq;
}

/** BM25 score of each doc against the query; comparable only within the slice. */
export function bm25Score(query: string, docs: readonly string[]): number[] {
  const queryTerms = bm25TermFreq(query);
  const out = new Array<number>(docs.length).fill(0);
  if (queryTerms.size === 0 || docs.length === 0) return out;
  const tfs: Array<Map<string, number>> = [];
  const docLen = new Array<number>(docs.length).fill(0);
  const df = new Map<string, number>();
  let totalLen = 0;
  for (let i = 0; i < docs.length; i++) {
    const tf = bm25TermFreq(docs[i]);
    tfs.push(tf);
    let len = 0;
    for (const count of tf.values()) len += count;
    docLen[i] = len;
    totalLen += len;
    for (const term of tf.keys()) df.set(term, (df.get(term) ?? 0) + 1);
  }
  let avgdl = 1.0;
  if (totalLen > 0) avgdl = totalLen / docs.length;
  const terms = [...queryTerms.keys()].sort(bytewiseCompare);
  for (let i = 0; i < docs.length; i++) {
    for (const term of terms) {
      const tf = tfs[i].get(term) ?? 0;
      if (tf === 0) continue;
      const dfTerm = df.get(term) ?? 0;
      const idf = Math.log(1 + (docs.length - dfTerm + 0.5) / (dfTerm + 0.5));
      const denom = tf + BM25_K1 * (1 - BM25_B + (BM25_B * docLen[i]) / avgdl);
      out[i] += (idf * (tf * (BM25_K1 + 1))) / denom;
    }
  }
  return out;
}

const encoder = new TextEncoder();

/** Go strings.TrimSpace: strip unicode White_Space runes from both ends. */
export function trimSpace(s: string): string {
  return s.replace(/^[\p{White_Space}]+|[\p{White_Space}]+$/gu, '');
}

export function trimSuffixCR(s: string): string {
  return s.endsWith('\r') ? s.slice(0, -1) : s;
}

/** Go strings.Fields: split on unicode space runs, drop empties. */
function fieldsOf(s: string): string[] {
  return s.split(/[\p{White_Space}]+/u).filter((x) => x !== '');
}

/** Go strings.FieldsFunc with a rune predicate. */
function fieldsFunc(s: string, pred: (r: string) => boolean): string[] {
  const out: string[] = [];
  let cur = '';
  for (const r of s) {
    if (pred(r)) {
      if (cur !== '') out.push(cur);
      cur = '';
    } else {
      cur += r;
    }
  }
  if (cur !== '') out.push(cur);
  return out;
}

/** Go strings.Trim(s, cutset): strip cutset runes from both ends. */
function trimCutset(s: string, cutset: string): string {
  const cuts = new Set([...cutset]);
  let lo = 0;
  let hi = s.length;
  // Cutset members in Go call sites are ASCII; code-unit indexing matches rune indexing there.
  while (lo < hi && cuts.has(s[lo])) lo++;
  while (hi > lo && cuts.has(s[hi - 1])) hi--;
  return s.slice(lo, hi);
}

export function hasAnyPrefix(s: string, prefixes: readonly string[]): boolean {
  for (const p of prefixes) {
    if (s.startsWith(p)) return true;
  }
  return false;
}

export function containsAny(s: string, words: readonly string[]): boolean {
  for (const w of words) {
    if (s.includes(w)) return true;
  }
  return false;
}

function f(x: number): number {
  return Math.fround(x);
}

function ratio(a: number, b: number): number {
  if (b <= 0) return 0;
  return a / b;
}

function maxOf(v: readonly number[]): number {
  let m = 0;
  for (const x of v) m = Math.max(m, x);
  return m;
}

export function rankFrac(v: readonly number[]): number[] {
  const order = v.map((_, i) => i);
  // Stable descending sort (Go sort.SliceStable); Array.sort is stable.
  order.sort((a, b) => v[b] - v[a]);
  const out = new Array<number>(v.length).fill(0);
  let greater = 0;
  for (let k = 0; k < order.length; k++) {
    const i = order[k];
    if (k > 0 && v[i] < v[order[k - 1]]) greater = k;
    out[i] = greater / Math.max(1, v.length);
  }
  return out;
}

export function nearestProximity(flags: readonly boolean[]): number[] {
  const n = flags.length;
  const dist = new Array<number>(n).fill(0);
  const inf = 1 << 28;
  let last = -inf;
  for (let i = 0; i < n; i++) {
    if (flags[i]) last = i;
    dist[i] = i - last;
  }
  last = inf;
  for (let i = n - 1; i >= 0; i--) {
    if (flags[i]) last = i;
    const d = last - i;
    if (d < dist[i]) dist[i] = d;
  }
  const out = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    if (dist[i] < inf / 2) out[i] = 1.0 / (1.0 + dist[i]);
  }
  return out;
}

function queryTail(s: string): string {
  const lines = trimSpace(s).split('\n');
  const tail: string[] = [];
  for (let i = lines.length - 1; i >= 0 && tail.length < 3; i--) {
    const t = trimSpace(lines[i]);
    if (t !== '') tail.push(t);
  }
  tail.reverse();
  return tail.join('\n');
}

/** Filler-only query words (Go: vagueFillerWords in trim.go). Trim refusal reads this set. */
export const VAGUE_FILLER_WORDS: Record<string, true> = {};
for (const w of 'ok okay yes yep sure thanks continue go proceed done next please fix check look help this that now try again run do did does can could would should will have has had just make work working not still broken wrong issue problem bug stuff thing here there you we me my your same also yet lgtm ship ahead good 继续 好的 谢谢'.split(
  ' ',
)) {
  VAGUE_FILLER_WORDS[w] = true;
}

const WORD_CHAR_RE = /[\p{L}\p{Nd}_]/u;
const LOWER_RE = /\p{Ll}/u;
const UPPER_RE = /\p{Lu}/u;
const DIGIT_RE = /\p{Nd}/u;

function mayHaveParts(w: string): boolean {
  let digits = false;
  let others = false;
  for (const r of w) {
    const c = r.codePointAt(0) ?? 0;
    if (c >= 0x80 || r === '_' || (c >= 0x41 && c <= 0x5a)) return true;
    if (c >= 0x30 && c <= 0x39) digits = true;
    else others = true;
  }
  return digits && others;
}

function splitIdent(w: string[]): string[] {
  const parts: string[] = [];
  let start = 0;
  const cut = (end: number): void => {
    if (end > start) parts.push(w.slice(start, end).join('').toLowerCase());
    start = end;
  };
  for (let i = 0; i < w.length; i++) {
    if (w[i] === '_') {
      cut(i);
      start = i + 1;
      continue;
    }
    if (i === start || i === 0) continue;
    const prev = w[i - 1];
    const r = w[i];
    if (LOWER_RE.test(prev) && UPPER_RE.test(r)) cut(i);
    else if (UPPER_RE.test(prev) && UPPER_RE.test(r) && i + 1 < w.length && LOWER_RE.test(w[i + 1])) cut(i);
    else if (DIGIT_RE.test(prev) !== DIGIT_RE.test(r) && prev !== '_') cut(i);
  }
  cut(w.length);
  return parts;
}

/** Go tokenize: lowercase words plus sub-identifier parts as terms; CJK bigrams as words. */
export function tokenize(s: string): { words: string[]; terms: string[] } {
  const words: string[] = [];
  const terms: string[] = [];
  const cps = [...s];
  let start = -1;
  let cjkRun: string[] = [];
  const flush = (end: number): void => {
    if (start < 0) return;
    const raw = cps.slice(start, end).join('');
    start = -1;
    const word = raw.toLowerCase();
    if (byteLen(word) < 2 || STOPWORDS[word] === true) return;
    words.push(word);
    terms.push(word);
    if (!mayHaveParts(raw)) return;
    const parts = splitIdent([...raw]);
    if (parts.length > 1) {
      for (const p of parts) {
        if (byteLen(p) >= 2 && STOPWORDS[p] !== true) terms.push(p);
      }
    }
  };
  const flushCJK = (): void => {
    if (cjkRun.length === 0) return;
    if (cjkRun.length >= 2) {
      for (let j = 0; j + 1 < cjkRun.length; j++) {
        const bg = cjkRun[j] + cjkRun[j + 1];
        words.push(bg);
        terms.push(bg);
      }
    }
    cjkRun = [];
  };
  for (let i = 0; i < cps.length; i++) {
    const r = cps[i];
    if (isCJK(r)) {
      flush(i);
      cjkRun.push(r);
    } else if (WORD_CHAR_RE.test(r)) {
      flushCJK();
      if (start < 0) start = i;
    } else {
      flush(i);
      flushCJK();
    }
  }
  flush(cps.length);
  flushCJK();
  return { words, terms };
}

function dedupe(s: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const x of s) {
    if (!seen.has(x)) {
      seen.add(x);
      out.push(x);
    }
  }
  return out;
}

function ngrams(words: readonly string[]): { bi: Set<string>; tri: Set<string> } {
  const bi = new Set<string>();
  const tri = new Set<string>();
  for (let j = 0; j + 1 < words.length; j++) {
    bi.add(words[j] + ' ' + words[j + 1]);
    if (j + 2 < words.length) tri.add(words[j] + ' ' + words[j + 1] + ' ' + words[j + 2]);
  }
  return { bi, tri };
}

export function compoundTerms(query: string): string[] {
  const fl = fieldsFunc(query, (r) => /[\p{White_Space}"'`()[\]{}<>,;=|]/u.test(r));
  const out: string[] = [];
  const seen = new Set<string>();
  for (let fld0 of fl) {
    fld0 = trimCutset(fld0, '.:!?*#');
    if (byteLen(fld0) < 4 || seen.has(fld0)) continue;
    let structured = /[._\/:\-\\]/.test(fld0);
    if (!structured) {
      const bs = encoder.encode(fld0);
      for (let i = 1; i < bs.length; i++) {
        if (bs[i - 1] >= 0x61 && bs[i - 1] <= 0x7a && bs[i] >= 0x41 && bs[i] <= 0x5a) {
          structured = true;
          break;
        }
      }
    }
    if (!structured) continue;
    seen.add(fld0);
    out.push(fld0.toLowerCase());
    if (out.length === MAX_COMPOUNDS) break;
  }
  return out;
}

export function exactCaseSymbols(query: string): string[] {
  const fl = fieldsFunc(query, (r) => !WORD_CHAR_RE.test(r));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const fld of fl) {
    if (byteLen(fld) < 5 || seen.has(fld)) continue;
    let hasUpper = false;
    let hasLower = false;
    let hasUnder = false;
    for (const r of fld) {
      if (UPPER_RE.test(r)) hasUpper = true;
      else if (LOWER_RE.test(r)) hasLower = true;
      else if (r === '_') hasUnder = true;
    }
    const firstRune = [...fld][0];
    const firstSize = byteLen(firstRune);
    let isCamel = false;
    if (hasUpper && hasLower && firstSize < byteLen(fld)) {
      const rest = [...fld].slice(1).join('');
      isCamel = [...rest].some((r) => UPPER_RE.test(r));
    }
    const low = fld.toLowerCase();
    const isAllCaps =
      hasUpper && !hasLower && byteLen(fld) >= 5 && VAGUE_FILLER_WORDS[low] !== true && STOPWORDS[low] !== true;
    if (isCamel || isAllCaps || (hasUnder && byteLen(fld) >= 6)) {
      seen.add(fld);
      out.push(fld);
      if (out.length >= 32) break;
    }
  }
  return out;
}

export function queryBasenames(query: string): string[] {
  const fl = fieldsFunc(query, (r) => /[\p{White_Space}"'`()[\]{}<>,;=|:]/u.test(r));
  const out: string[] = [];
  const seen = new Set<string>();
  for (let fld0 of fl) {
    fld0 = trimCutset(fld0, '.,!?*#');
    if (byteLen(fld0) < 4) continue;
    let base = fld0;
    const slash = Math.max(fld0.lastIndexOf('/'), fld0.lastIndexOf('\\'));
    if (slash >= 0) base = fld0.slice(slash + 1);
    const dot = base.lastIndexOf('.');
    if (dot > 0 && dot < base.length - 1 && byteLen(base) - byteLen(base.slice(0, dot)) <= 6) {
      const low = base.toLowerCase();
      if (!seen.has(low)) {
        seen.add(low);
        out.push(low);
        if (out.length >= 16) break;
      }
    }
  }
  return out;
}

export function queryPathDirs(query: string): string[] {
  const fl = fieldsFunc(query, (r) => /[\p{White_Space}"'`()[\]{}<>,;=|:]/u.test(r));
  const out: string[] = [];
  const seen = new Set<string>();
  for (let fld0 of fl) {
    fld0 = trimCutset(fld0, '.,!?*#');
    if (byteLen(fld0) < 5 || !fld0.includes('/')) continue;
    const parts = fld0.toLowerCase().split('/');
    for (let i = 0; i + 1 < parts.length; i++) {
      if (byteLen(parts[i]) >= 2 && byteLen(parts[i + 1]) >= 2) {
        const seg = parts[i] + '/' + parts[i + 1];
        if (byteLen(seg) >= 5 && !seen.has(seg)) {
          seen.add(seg);
          out.push(seg);
          if (out.length >= 16) return out;
        }
      }
    }
  }
  return out;
}

export function queryCharTrigrams(qWords: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const w of qWords) {
    const runes = [...w];
    if (runes.length < 4) continue;
    const starts = [0];
    if (runes.length >= 6) starts.push(Math.floor((runes.length - 3) / 2));
    if (runes.length >= 5) starts.push(runes.length - 3);
    for (const s of starts) {
      const tg = runes.slice(s, s + 3).join('');
      if (!seen.has(tg)) {
        seen.add(tg);
        out.push(tg);
        if (out.length >= 48) return out;
      }
    }
  }
  return out;
}

function identifierDensity(line: string): number {
  const flds = fieldsOf(line);
  if (flds.length === 0) return 0;
  let idCnt = 0;
  for (let fld0 of flds) {
    fld0 = trimCutset(fld0, '"\'`()[]{}<>,.;:');
    if (byteLen(fld0) < 4) continue;
    if (/[_\/.]/.test(fld0)) {
      idCnt++;
      continue;
    }
    const bs = encoder.encode(fld0);
    for (let i = 1; i < bs.length; i++) {
      if (bs[i - 1] >= 0x61 && bs[i - 1] <= 0x7a && bs[i] >= 0x41 && bs[i] <= 0x5a) {
        idCnt++;
        break;
      }
    }
  }
  return idCnt / flds.length;
}

function isAlphaNumOrUnderByte(c: number): boolean {
  return (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) || (c >= 0x30 && c <= 0x39) || c === 0x5f;
}

function maxNumberInLine(s: string): { best: number; found: boolean } {
  const bs = encoder.encode(s);
  let best = 0;
  let found = false;
  let i = 0;
  while (i < bs.length) {
    if (bs[i] < 0x30 || bs[i] > 0x39) {
      i++;
      continue;
    }
    if (i > 0 && (isAlphaNumOrUnderByte(bs[i - 1]) || bs[i - 1] === 0x2d)) {
      while (i < bs.length && isAlphaNumOrUnderByte(bs[i])) i++;
      continue;
    }
    let j = i;
    let dots = 0;
    while (j < bs.length && ((bs[j] >= 0x30 && bs[j] <= 0x39) || (bs[j] === 0x2e && dots === 0))) {
      if (bs[j] === 0x2e) dots++;
      j++;
    }
    if (j < bs.length && ((bs[j] >= 0x61 && bs[j] <= 0x7a) || (bs[j] >= 0x41 && bs[j] <= 0x5a) || bs[j] === 0x5f)) {
      if (j + 2 < bs.length && isAlphaNumOrUnderByte(bs[j + 2])) {
        i = j;
        continue;
      }
    }
    if (j - i >= 2 && j - i <= 12) {
      const v = Number(new TextDecoder().decode(bs.subarray(i, j)));
      if (!Number.isNaN(v) && Number.isFinite(v)) {
        if (!found || v > best) {
          best = v;
          found = true;
        }
      }
    }
    i = j;
  }
  return { best, found };
}

function isHexByte(c: number): boolean {
  return (c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66) || (c >= 0x41 && c <= 0x46);
}

function lowerASCIIByte(c: number): number {
  return c >= 0x41 && c <= 0x5a ? c + 0x61 - 0x41 : c;
}

/** Template key: digit runs and long hex runs collapse to one `0`, ASCII lowercased. */
export function template(s: string): string {
  const bs = encoder.encode(s);
  const out: number[] = [];
  let i = 0;
  while (i < bs.length) {
    const c = bs[i];
    if (c >= 0x30 && c <= 0x39) {
      while (i < bs.length && (isHexByte(bs[i]) || bs[i] === 0x2e || bs[i] === 0x3a)) i++;
      out.push(0x30);
      continue;
    }
    if (isHexByte(c)) {
      let j = i;
      while (j < bs.length && isHexByte(bs[j])) j++;
      if (j - i >= 8) {
        out.push(0x30);
        i = j;
        continue;
      }
    }
    out.push(lowerASCIIByte(c));
    i++;
  }
  return new TextDecoder().decode(Uint8Array.from(out));
}

export function stripLineNumberDetailed(line: string): { body: string; hasGutter: boolean; isArrow: boolean } {
  let i = 0;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
  const dStart = i;
  while (i < line.length && line[i] >= '0' && line[i] <= '9') i++;
  if (i === dStart || i - dStart > 7 || i >= line.length) return { body: line, hasGutter: false, isArrow: false };
  if (line.startsWith('→', i)) return { body: line.slice(i + 1), hasGutter: true, isArrow: true };
  if (line[i] === ':') {
    const isDigitAt = (k: number): boolean => k < line.length && line[k] >= '0' && line[k] <= '9';
    if (i - dStart === 2 && i + 3 < line.length && isDigitAt(i + 1) && isDigitAt(i + 2) && line[i + 3] === ':') {
      return { body: line, hasGutter: false, isArrow: false };
    }
    return { body: line.slice(i + 1), hasGutter: true, isArrow: false };
  }
  if (line[i] === '\t' || line[i] === '|') return { body: line.slice(i + 1), hasGutter: true, isArrow: false };
  return { body: line, hasGutter: false, isArrow: false };
}

export function stripLineNumberInfo(line: string): { body: string; hasGutter: boolean } {
  const r = stripLineNumberDetailed(line);
  return { body: r.body, hasGutter: r.hasGutter };
}

export function indentOf(line: string): number {
  const { body } = stripLineNumberInfo(line);
  let n = 0;
  for (const r of body) {
    if (r === ' ') n++;
    else if (r === '\t') n += 4;
    else return n;
  }
  return n;
}

function nonBlankNeighbours(blank: readonly boolean[]): { prev: number[]; next: number[] } {
  const prev = new Array<number>(blank.length).fill(-1);
  const next = new Array<number>(blank.length).fill(-1);
  let last = -1;
  for (let i = 0; i < blank.length; i++) {
    prev[i] = last;
    if (!blank[i]) last = i;
  }
  last = -1;
  for (let i = blank.length - 1; i >= 0; i--) {
    next[i] = last;
    if (!blank[i]) last = i;
  }
  return { prev, next };
}

export function blockHeaders(indent: readonly number[], blank: readonly boolean[]): number[] {
  const out = new Array<number>(indent.length).fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < indent.length; i++) {
    if (blank[i]) continue;
    while (stack.length > 0 && indent[stack[stack.length - 1]] >= indent[i]) stack.pop();
    if (stack.length > 0) out[i] = stack[stack.length - 1];
    stack.push(i);
  }
  return out;
}

function charMixFull(s: string): { alnum: number; upper: number; digit: number; punct: number; total: number } {
  let alnum = 0;
  let upper = 0;
  let digit = 0;
  let punct = 0;
  let total = 0;
  for (const r of s) {
    if (/[\p{White_Space}]/u.test(r)) continue;
    total++;
    if (/[\p{L}\p{Nd}]/u.test(r)) alnum++;
    else punct++;
    if (UPPER_RE.test(r)) upper++;
    if (DIGIT_RE.test(r)) digit++;
  }
  return { alnum, upper, digit, punct, total };
}

export const ERROR_WORDS: readonly string[] = [
  'error',
  'exception',
  'traceback',
  'fatal',
  'panic',
  'fail',
  'assert',
  'warning',
  'denied',
  'refused',
  'not found',
  'cannot',
  'unable to',
  'invalid',
  'segmentation',
  'undefined',
  'unexpected',
  'errno',
  'critical',
  'timeout',
  'timed out',
  'mismatch',
];
const TEST_WORDS: readonly string[] = [
  ' passed',
  ' failed',
  ' skipped',
  'xfail',
  'test session',
  'test summary',
  'failures:',
];
const TEST_PREFIXES: readonly string[] = ['ok ', 'fail', 'pass', '=== run', '--- pass', '--- fail', 'ran '];
export const SIG_WORDS: readonly string[] = [
  'def ',
  'async def ',
  'class ',
  'func ',
  'function ',
  'fn ',
  'pub ',
  'struct ',
  'interface ',
  'type ',
  'impl ',
  'public ',
  'private ',
  'protected ',
  'static ',
  'export ',
  'module ',
  'package ',
  'import ',
  'from ',
  '#include',
  'const ',
  'var ',
  'let ',
  '@',
];
const RET_CTRL_WORDS: readonly string[] = [
  'return ',
  'return\t',
  'throw ',
  'raise ',
  'panic(',
  'exit ',
  'fmt.errorf',
  'errors.new',
  'yield ',
  'break;',
  'continue;',
];
const IMPORT_WORDS: readonly string[] = ['import ', 'from ', '#include', 'require(', 'using ', 'use '];
const NOISE_LOG_WORDS: readonly string[] = [
  ' info ',
  ' debug ',
  ' trace ',
  'level=info',
  'level=debug',
  'level=trace',
  '"level":"info"',
  '"level":"debug"',
  '"level":"trace"',
  '"level": "info"',
  '"level": "debug"',
  '"level": "trace"',
  '[info]',
  '[debug]',
  '[trace]',
  'downloading ',
  'compiling ',
  'installing ',
  'resolving ',
  'unpacking ',
  'fetched ',
  'reusing cached',
];
const CTRL_GUARD_PREFIXES: readonly string[] = [
  'if ',
  'if(',
  'elif ',
  'else:',
  'else {',
  '} else',
  'for ',
  'for(',
  'while ',
  'while(',
  'switch ',
  'switch(',
  'case ',
  'try:',
  'try {',
  'except ',
  'except:',
  'catch ',
  'catch(',
  'match ',
  'with ',
  'guard ',
  'defer ',
];
const WASTE_SUBSTRINGS: readonly string[] = [
  '__pycache__',
  '.egg-info',
  'node_modules/',
  '.min.js',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  '.ds_store',
];

function isDigitByte(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

function hasPath(s: string): boolean {
  if (!/[\\/]/.test(s)) return false;
  for (let fld0 of fieldsOf(s)) {
    fld0 = trimCutset(fld0, '"\'`(),;:[]');
    const slash = Math.max(fld0.lastIndexOf('/'), fld0.lastIndexOf('\\'));
    if (slash >= 0 && slash < fld0.length - 1 && fld0.slice(slash).includes('.') && /[\p{L}]/u.test(fld0)) {
      return true;
    }
  }
  return false;
}

function isSection(body: string, trimmed: string): boolean {
  if ((body.startsWith('[') && body.endsWith(']')) || body.startsWith('==>') || body.startsWith('file:')) return true;
  if (byteLen(body) < 80 && body.endsWith(':') && !/[(){}=]/.test(body)) return true;
  let letters = 0;
  let uppers = 0;
  for (const r of trimmed) {
    if (/[\p{L}]/u.test(r)) {
      letters++;
      if (UPPER_RE.test(r)) uppers++;
    }
  }
  return letters >= 4 && letters === uppers && byteLen(trimmed) < 60;
}

export function isKeyValue(body: string): boolean {
  const bs = encoder.encode(body);
  let i = 0;
  while (
    i < bs.length &&
    (bs[i] === 0x5f || bs[i] === 0x2e || bs[i] === 0x2d || (bs[i] >= 0x61 && bs[i] <= 0x7a) || isDigitByte(bs[i]))
  ) {
    i++;
  }
  if (i === 0) return false;
  while (i < bs.length && bs[i] === 0x20) i++;
  return i + 1 < bs.length && (bs[i] === 0x3a || bs[i] === 0x3d) && bs[i + 1] !== 0x3d;
}

function numbered(body: string): boolean {
  const bs = encoder.encode(body);
  let i = 0;
  while (i < bs.length && isDigitByte(bs[i])) i++;
  return i > 0 && i + 1 < bs.length && (bs[i] === 0x2e || bs[i] === 0x29) && bs[i + 1] === 0x20;
}

export function isReturnControl(body: string): boolean {
  return body === 'return' || hasAnyPrefix(body, RET_CTRL_WORDS);
}

export function isImportDecl(body: string): boolean {
  return hasAnyPrefix(body, IMPORT_WORDS);
}

export function isCommentLine(body: string): boolean {
  return (
    body.startsWith('//') ||
    body.startsWith('/*') ||
    body.startsWith('* ') ||
    body.startsWith('# ') ||
    body.startsWith('-- ') ||
    body === '#' ||
    body === '*' ||
    body === '*/'
  );
}

export function isClosingPunct(body: string): boolean {
  if (byteLen(body) === 0 || byteLen(body) > 6) return false;
  if (body === 'end' || body === 'fi' || body === 'done') return true;
  for (const r of body) {
    if (!'{}[]();,'.includes(r)) return false;
  }
  return true;
}

function isCtrlGuardLine(body: string): boolean {
  return body === 'else' || body === 'try' || body === 'finally:' || hasAnyPrefix(body, CTRL_GUARD_PREFIXES);
}

export function isNoiseLogLine(trimmed: string, lower: string, body: string): boolean {
  void trimmed;
  if (containsAny(lower, ERROR_WORDS)) return false;
  return containsAny(lower, NOISE_LOG_WORDS) || body.startsWith('ok\t') || body.startsWith('pass ');
}

export function isTimestampLogLine(trimmed: string): boolean {
  if (byteLen(trimmed) < 8) return false;
  const bs = encoder.encode(trimmed);
  let s = bs;
  if (s[0] === 0x5b && s.length >= 10) s = s.subarray(1);
  if (
    s.length >= 10 &&
    (s[0] === 0x31 || s[0] === 0x32) &&
    isDigitByte(s[1]) &&
    isDigitByte(s[2]) &&
    isDigitByte(s[3]) &&
    ((s[4] === 0x2d && s[7] === 0x2d) || (s[4] === 0x2f && s[7] === 0x2f)) &&
    isDigitByte(s[5]) &&
    isDigitByte(s[6]) &&
    isDigitByte(s[8]) &&
    isDigitByte(s[9])
  ) {
    return true;
  }
  if (
    s.length >= 8 &&
    isDigitByte(s[0]) &&
    isDigitByte(s[1]) &&
    s[2] === 0x3a &&
    isDigitByte(s[3]) &&
    isDigitByte(s[4]) &&
    s[5] === 0x3a &&
    isDigitByte(s[6]) &&
    isDigitByte(s[7])
  ) {
    return true;
  }
  if (
    bs.length >= 15 &&
    bs[3] === 0x20 &&
    bs[6] === 0x20 &&
    bs[9] === 0x3a &&
    bs[12] === 0x3a &&
    isDigitByte(bs[7]) &&
    isDigitByte(bs[8]) &&
    isDigitByte(bs[10]) &&
    isDigitByte(bs[11])
  ) {
    const mon = new TextDecoder().decode(bs.subarray(0, 3));
    if (['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].includes(mon)) return true;
  }
  return false;
}

function isWasteLine(trimmed: string, lower: string): boolean {
  if (containsAny(lower, WASTE_SUBSTRINGS)) return true;
  const bs = encoder.encode(trimmed);
  let hexRun = 0;
  let hexDig = 0;
  let hexLet = 0;
  let b64Run = 0;
  let b64Upper = 0;
  let b64Lower = 0;
  let b64Dig = 0;
  let b64Slash = 0;
  for (let i = 0; i <= bs.length; i++) {
    const c = i < bs.length ? bs[i] : 0;
    if (i < bs.length && isHexByte(c)) {
      hexRun++;
      if (isDigitByte(c)) hexDig++;
      else hexLet++;
    } else {
      if (hexRun >= 32 && hexDig >= 4 && hexLet >= 4) return true;
      hexRun = 0;
      hexDig = 0;
      hexLet = 0;
    }
    const isB64 =
      i < bs.length &&
      ((c >= 0x61 && c <= 0x7a) ||
        (c >= 0x41 && c <= 0x5a) ||
        isDigitByte(c) ||
        c === 0x2b ||
        c === 0x2f ||
        c === 0x3d);
    if (isB64) {
      b64Run++;
      if (c >= 0x41 && c <= 0x5a) b64Upper++;
      else if (c >= 0x61 && c <= 0x7a) b64Lower++;
      else if (isDigitByte(c)) b64Dig++;
      else if (c === 0x2f) b64Slash++;
    } else {
      const adjUnder = (i < bs.length && c === 0x5f) || (i - b64Run - 1 >= 0 && bs[i - b64Run - 1] === 0x5f);
      if (
        !adjUnder &&
        b64Run >= 48 &&
        b64Upper >= 4 &&
        b64Lower >= 4 &&
        b64Dig >= 4 &&
        b64Slash <= Math.floor(b64Run / 12)
      ) {
        return true;
      }
      b64Run = 0;
      b64Upper = 0;
      b64Lower = 0;
      b64Dig = 0;
      b64Slash = 0;
    }
  }
  return false;
}

function hasURLOrSHA(s: string): boolean {
  if (s.includes('http://') || s.includes('https://')) return true;
  const bs = encoder.encode(s);
  let run = 0;
  let hasD = false;
  let hasA = false;
  for (let i = 0; i <= bs.length; i++) {
    if (i < bs.length && isHexByte(bs[i])) {
      run++;
      if (isDigitByte(bs[i])) hasD = true;
      else hasA = true;
    } else {
      if (run >= 7 && run <= 40 && hasD && hasA) {
        const prevOK = i - run - 1 < 0 || !isAlphaNumOrUnderByte(bs[i - run - 1]);
        const nextOK = i >= bs.length || !isAlphaNumOrUnderByte(bs[i]);
        if (prevOK && nextOK) return true;
      }
      run = 0;
      hasD = false;
      hasA = false;
    }
  }
  return false;
}

/** The 13 kind flags in column order (Go: lineKinds). */
function lineKinds(trimmed: string, lower: string, body: string): Float32Array {
  const k = new Float32Array(F.kBullet - F.kError + 1);
  const set = (idx: number, ok: boolean): void => {
    if (ok) k[idx - F.kError] = 1;
  };
  if (trimmed === '') return k;
  set(F.kError, containsAny(lower, ERROR_WORDS));
  set(F.kTest, containsAny(body, TEST_WORDS) || hasAnyPrefix(body, TEST_PREFIXES));
  set(F.kPath, hasPath(trimmed));
  set(F.kPathline, hasPathLine(trimmed));
  set(F.kHeading, body.startsWith('#') && body.replace(/^#+/, '').startsWith(' '));
  set(
    F.kDiff,
    body.startsWith('diff --git') ||
      body.startsWith('@@') ||
      body.startsWith('+++ ') ||
      body.startsWith('--- a/') ||
      body.startsWith('index '),
  );
  set(F.kSection, isSection(body, trimmed));
  set(F.kSignature, hasAnyPrefix(body, SIG_WORDS));
  set(F.kJsonkey, body.startsWith('"') && body.includes('":'));
  set(F.kSeparator, byteLen(body) >= 3 && !/[\p{L}\p{Nd}]/u.test(body));
  set(
    F.kFrame,
    (lower.includes('file "') && lower.includes(', line ')) ||
      (body.startsWith('at ') && body.includes('(')) ||
      body.startsWith('goroutine '),
  );
  set(F.kKv, isKeyValue(body));
  set(F.kBullet, hasAnyPrefix(body, ['- ', '* ', '• ', '+ ']) || numbered(body));
  return k;
}

export function lineFeatures(context: string, query: string): { lines: string[]; rows: Float32Array[] } {
  const r = lineFeaturesWithAux(context, query);
  return { lines: r.lines, rows: r.rows };
}

/** Stage-1 rows plus the aux state stage-2 reuses (Go: LineFeaturesWithAux). */
export function lineFeaturesWithAux(
  context: string,
  queryIn: string,
): { lines: string[]; rows: Float32Array[]; aux: Stage2Aux } {
  let query = queryIn;
  {
    const qb = encoder.encode(query);
    let cut = qb.length - MAX_QUERY_BYTES;
    if (cut > 0) {
      while (cut < qb.length && (qb[cut] & 0xc0) === 0x80) cut++;
      query = new TextDecoder().decode(qb.subarray(cut));
    }
  }
  const lines = context.split('\n');
  const n = lines.length;
  const rows: Float32Array[] = [];
  const flat = new Float32Array(n * 134);
  for (let i = 0; i < n; i++) rows.push(flat.subarray(i * 134, (i + 1) * 134));

  const bm = bm25Score(query, lines);
  const tail = queryTail(query);
  const bmTail = tail !== trimSpace(query) ? bm25Score(tail, lines) : bm;
  const bmMax = maxOf(bm);
  const tailMax = maxOf(bmTail);

  const ids = new Map<string, number>();
  const dfArr: number[] = [];
  const lineTerms: Int32Array[] = [];
  const lineTFs: TermTF[][] = [];
  const lineSubLen = new Array<number>(n).fill(0);
  let totalSubLen = 0;
  const lineWords: string[][] = [];
  for (let i = 0; i < n; i++) {
    const { words, terms } = tokenize(lines[i]);
    lineWords.push(words);
    const rawIDs: number[] = [];
    for (const t of terms) {
      let id = ids.get(t);
      if (id === undefined) {
        id = dfArr.length;
        ids.set(t, id);
        dfArr.push(0);
      }
      rawIDs.push(id);
    }
    rawIDs.sort((a, b) => a - b);
    const set: number[] = [];
    const tfs: TermTF[] = [];
    for (let k = 0; k < rawIDs.length;) {
      const id = rawIDs[k];
      let j = k + 1;
      while (j < rawIDs.length && rawIDs[j] === id) j++;
      set.push(id);
      tfs.push({ id, tf: j - k });
      dfArr[id]++;
      k = j;
    }
    lineTerms.push(Int32Array.from(set));
    lineTFs.push(tfs);
    lineSubLen[i] = rawIDs.length;
    totalSubLen += rawIDs.length;
  }
  const df = Int32Array.from(dfArr);
  const idf = new Array<number>(df.length).fill(0);
  for (let id = 0; id < df.length; id++) {
    idf[id] = Math.log(1 + (n - df[id] + 0.5) / (df[id] + 0.5));
  }

  const { words: qWords, terms: qTermsRaw } = tokenize(query);
  const qTerms = dedupe(qTermsRaw);
  const inQuery = new Array<boolean>(df.length).fill(false);
  let qIDFSum = 0;
  let found = 0;
  for (const t of qTerms) {
    const id = ids.get(t);
    if (id !== undefined) {
      inQuery[id] = true;
      qIDFSum += idf[id];
      found++;
    }
  }
  const { terms: tailTerms } = tokenize(tail);
  const inTail = new Array<boolean>(df.length).fill(false);
  let tailIDFSum = 0;
  for (const t of dedupe(tailTerms)) {
    const id = ids.get(t);
    if (id !== undefined) {
      inTail[id] = true;
      tailIDFSum += idf[id];
    }
  }

  let avgSubDL = 1.0;
  if (totalSubLen > 0 && n > 0) avgSubDL = totalSubLen / n;
  const subBM = new Array<number>(n).fill(0);
  const subBMTail = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    if (lineTFs[i].length === 0) continue;
    const dlNorm = BM25_K1 * (1 - BM25_B + (BM25_B * lineSubLen[i]) / avgSubDL);
    let sAll = 0;
    let sTail = 0;
    for (const pair of lineTFs[i]) {
      const inQ = inQuery[pair.id];
      const inT = inTail[pair.id];
      if (!inQ && !inT) continue;
      const tf = pair.tf;
      const contrib = (idf[pair.id] * (tf * (BM25_K1 + 1))) / (tf + dlNorm);
      if (inQ) sAll += contrib;
      if (inT) sTail += contrib;
    }
    subBM[i] = sAll;
    subBMTail[i] = sTail;
  }
  const subBMMax = maxOf(subBM);
  const subBMTailMax = maxOf(subBMTail);

  const { bi: bigrams, tri: trigrams } = ngrams(qWords);
  const compounds = compoundTerms(query);
  const tailCompounds = compoundTerms(tail);
  const caseSyms = exactCaseSymbols(query);
  const qBasenames = queryBasenames(query);
  const qPathDirs = queryPathDirs(query);
  const qCharTris = queryCharTrigrams(qWords);

  const blank = new Array<boolean>(n).fill(false);
  const indent = new Array<number>(n).fill(0);
  const hasGutter = new Array<boolean>(n).fill(false);
  const tmplKeys = new Array<string>(n).fill('');
  const dupCount = new Map<string, number>();
  const tmplCount = new Map<string, number>();
  const tmplLastIdx = new Map<string, number>();
  const trimmedLines = new Array<string>(n).fill('');
  const lowerLines = new Array<string>(n).fill('');
  const bodyLines = new Array<string>(n).fill('');
  let nonBlankCount = 0;
  let sumLineLen = 0;
  let gutterCount = 0;
  const lineMaxNum = new Array<number>(n).fill(0);
  const allNums: number[] = [];
  let crlfStrippedBytes = 0;
  for (let i = 0; i < n; i++) {
    const line = lines[i];
    const lineNoCR = trimSuffixCR(line);
    if (byteLen(lineNoCR) < byteLen(line)) crlfStrippedBytes++;
    const trimmed = trimSpace(lineNoCR);
    trimmedLines[i] = trimmed;
    const lower = trimmed.toLowerCase();
    lowerLines[i] = lower;
    blank[i] = trimmed === '';
    const bodyInfo = stripLineNumberInfo(lineNoCR);
    bodyLines[i] = trimSpace(bodyInfo.body).toLowerCase();
    hasGutter[i] = bodyInfo.hasGutter;
    if (bodyInfo.hasGutter) gutterCount++;
    indent[i] = indentOf(lineNoCR);
    if (!blank[i]) {
      nonBlankCount++;
      sumLineLen += byteLen(lineNoCR);
      dupCount.set(trimmed, (dupCount.get(trimmed) ?? 0) + 1);
      const tk = template(trimSpace(bodyInfo.body));
      tmplKeys[i] = tk;
      tmplCount.set(tk, (tmplCount.get(tk) ?? 0) + 1);
      tmplLastIdx.set(tk, i);
      const mx = maxNumberInLine(bodyInfo.body);
      if (mx.found) {
        lineMaxNum[i] = mx.best;
        allNums.push(mx.best);
      }
    } else {
      dupCount.set('', (dupCount.get('') ?? 0) + 1);
      tmplKeys[i] = '';
      tmplCount.set('', (tmplCount.get('') ?? 0) + 1);
    }
  }

  let numOutlierThresh = Infinity;
  if (allNums.length >= 6) {
    allNums.sort((a, b) => a - b);
    const med = allNums[Math.floor(allNums.length / 2)];
    const p90 = allNums[Math.floor((allNums.length * 9) / 10)];
    if (med > 0 && p90 > med * 2.5) {
      numOutlierThresh = Math.max(med * 3.0, p90);
    } else if (med >= 0) {
      numOutlierThresh = Math.max(med * 5.0, 400.0);
    }
  }

  const tmplRunLen = new Array<number>(n).fill(0);
  for (let i = 0; i < n;) {
    let j = i + 1;
    while (j < n && tmplKeys[j] === tmplKeys[i]) j++;
    for (let k = i; k < j; k++) tmplRunLen[k] = j - i;
    i = j;
  }

  const { prev: prevNB, next: nextNB } = nonBlankNeighbours(blank);
  const headers = blockHeaders(indent, blank);
  const tmplSeen = new Set<string>();
  const dupSeen = new Set<string>();
  const cover = new Array<number>(n).fill(0);
  const compound = new Array<number>(n).fill(0);
  let bmSum = 0;
  let bmSqSum = 0;
  let subBmSum = 0;
  let subBmSqSum = 0;
  let covSum = 0;
  let covSqSum = 0;
  let covMaxAll = 0;
  let dupLines = 0;
  let codeLines = 0;
  let diffLines = 0;
  let jsonLines = 0;
  let errLines = 0;
  let grepLines = 0;
  const isErrOrFrame = new Array<boolean>(n).fill(false);
  const isDiffChg = new Array<boolean>(n).fill(false);
  const normCtxLen = byteLen(context) - crlfStrippedBytes;
  const ctxBytesF = Math.max(1, normCtxLen);
  let meanLineLen = 1.0;
  if (nonBlankCount > 0) meanLineLen = sumLineLen / nonBlankCount;

  for (let i = 0; i < n; i++) {
    const line = lines[i];
    const lineNoCR = trimSuffixCR(line);
    const r = rows[i];
    const trimmed = trimmedLines[i];
    const lower = lowerLines[i];
    const bodyLower = bodyLines[i];
    const set = lineTerms[i];
    let cov = 0;
    let covIDF = 0;
    let covMax = 0;
    let idfSum = 0;
    let idfMax = 0;
    let uniq = 0;
    let rareCnt = 0;
    let tailIDF = 0;
    let witSum = 0;
    let witMax = 0;
    for (const id of set) {
      if (inTail[id]) tailIDF += idf[id];
      idfSum += idf[id];
      idfMax = Math.max(idfMax, idf[id]);
      if (df[id] === 1) uniq++;
      if (df[id] <= 2) rareCnt++;
      if (inQuery[id]) {
        cov++;
        covIDF += idf[id];
        covMax = Math.max(covMax, idf[id]);
        if (df[id] > 0) {
          const w1 = 1.0 / df[id];
          witSum += w1;
          if (w1 > witMax) witMax = w1;
        }
      }
    }
    let hits = 0;
    let longest = 0;
    for (const c of compounds) {
      if (lower.includes(c)) {
        hits++;
        longest = Math.max(longest, byteLen(c));
      }
    }
    let tailHits = 0;
    for (const c of tailCompounds) {
      if (lower.includes(c)) tailHits++;
    }
    let caseHits = 0;
    for (const s of caseSyms) {
      if (line.includes(s)) caseHits++;
    }
    let baseHit = 0;
    for (const bn of qBasenames) {
      if (lower.includes(bn)) {
        baseHit = 1;
        break;
      }
    }
    let bi = 0;
    let tri = 0;
    const w = lineWords[i];
    for (let j = 0; j + 1 < w.length; j++) {
      if (bigrams.has(w[j] + ' ' + w[j + 1])) bi++;
      if (j + 2 < w.length && trigrams.has(w[j] + ' ' + w[j + 1] + ' ' + w[j + 2])) tri++;
    }
    cover[i] = ratio(covIDF, qIDFSum);
    compound[i] = hits;
    if (!blank[i]) {
      bmSum += bm[i];
      bmSqSum += bm[i] * bm[i];
      subBmSum += subBM[i];
      subBmSqSum += subBM[i] * subBM[i];
      covSum += cover[i];
      covSqSum += cover[i] * cover[i];
      covMaxAll = Math.max(covMaxAll, cover[i]);
    }
    r[F.bm25] = f(bm[i]);
    r[F.bm25Norm] = f(ratio(bm[i], bmMax));
    r[F.subBm25] = f(subBM[i]);
    r[F.subBm25Norm] = f(ratio(subBM[i], subBMMax));
    r[F.subBm25TailNorm] = f(ratio(subBMTail[i], subBMTailMax));
    r[F.lineByteShare] = f((byteLen(lineNoCR) + 1) / ctxBytesF);
    r[F.qWitnessSum] = f(Math.min(3.0, witSum) / 3.0);
    r[F.qWitnessMax] = f(witMax);
    if (isWasteLine(trimmed, lower)) r[F.kWaste] = 1;
    if (isCtrlGuardLine(bodyLower)) r[F.kCtrlGuard] = 1;
    if (isTimestampLogLine(trimmed)) r[F.kTsLog] = 1;
    for (const pd of qPathDirs) {
      if (lower.includes(pd)) {
        r[F.hasQueryPathDir] = 1;
        break;
      }
    }
    if (qCharTris.length > 0 && byteLen(lower) >= 3) {
      let triHits = 0;
      for (const tg of qCharTris) {
        if (lower.includes(tg)) triHits++;
      }
      r[F.qTrigramSim] = f(triHits / qCharTris.length);
    }
    r[F.coverTail] = f(ratio(tailIDF, tailIDFSum));
    r[F.bm25TailNorm] = f(ratio(bmTail[i], tailMax));
    r[F.cover] = f(ratio(cov, found));
    r[F.coverIdf] = f(cover[i]);
    r[F.coverN] = f(cov);
    r[F.coverMaxidf] = f(covMax);
    r[F.compoundHits] = f(hits);
    r[F.compoundMaxlen] = f(Math.log1p(longest));
    r[F.bigramHits] = f(bi);
    r[F.trigramHits] = f(tri);
    if (set.length > 0) {
      r[F.idfMean] = f(idfSum / set.length);
      r[F.uniqFrac] = f(uniq / set.length);
    }
    r[F.idfMax] = f(idfMax);
    const kinds = lineKinds(trimmed, lower, bodyLower);
    r.set(kinds, F.kError);
    const diffAdd = bodyLower.startsWith('+') && !bodyLower.startsWith('+++');
    const diffDel = bodyLower.startsWith('-') && !bodyLower.startsWith('---') && !bodyLower.startsWith('- ');
    const retCtrl = isReturnControl(bodyLower);
    const impDecl = isImportDecl(bodyLower);
    const comment = isCommentLine(bodyLower);
    const noiseLog = isNoiseLogLine(trimmed, lower, bodyLower);
    const closePunct = isClosingPunct(bodyLower);
    const urlSha = hasURLOrSHA(trimmed);
    const numOut = lineMaxNum[i] >= numOutlierThresh && lineMaxNum[i] > 0;
    const ansiCtrl = lineNoCR.includes('\x1b[') || lineNoCR.includes('\r');
    if (diffAdd) {
      r[F.kDiffAdd] = 1;
      isDiffChg[i] = true;
    }
    if (diffDel) {
      r[F.kDiffDel] = 1;
      isDiffChg[i] = true;
    }
    if (retCtrl) r[F.kReturnCtrl] = 1;
    if (impDecl) r[F.kImportDecl] = 1;
    if (comment) r[F.kComment] = 1;
    if (noiseLog) r[F.kNoiseLog] = 1;
    if (closePunct) r[F.kClosePunct] = 1;
    if (urlSha) r[F.kUrlSha] = 1;
    if (numOut) r[F.kNumOutlier] = 1;
    if (ansiCtrl) r[F.kAnsiCtrl] = 1;
    if (!blank[i]) {
      if ((dupCount.get(trimmed) ?? 0) > 1) dupLines++;
      if (r[F.kSignature] === 1 || retCtrl || impDecl || closePunct || /[{};]/.test(bodyLower)) codeLines++;
      if (r[F.kDiff] === 1 || diffAdd || diffDel) diffLines++;
      if (r[F.kJsonkey] === 1) jsonLines++;
      if (r[F.kError] === 1 || r[F.kFrame] === 1) {
        errLines++;
        isErrOrFrame[i] = true;
      }
      if (r[F.kPathline] === 1) grepLines++;
    }
    r[F.dup] = f(Math.log1p((dupCount.get(trimmed) ?? 0) - 1));
    const tc = tmplCount.get(tmplKeys[i]) ?? 0;
    r[F.tmpl] = f(Math.log1p(Math.max(0, tc - 1)));
    if (!tmplSeen.has(tmplKeys[i])) {
      tmplSeen.add(tmplKeys[i]);
      r[F.tmplFirst] = 1;
    }
    if (tc > 0) r[F.tmplRarity] = f(1.0 / tc);
    if (!blank[i] && tmplLastIdx.get(tmplKeys[i]) === i) r[F.tmplLast] = 1;
    if (!dupSeen.has(trimmed)) {
      dupSeen.add(trimmed);
      r[F.dupFirst] = 1;
    }
    r[F.tmplRunLen] = f(Math.log1p(tmplRunLen[i]));
    if (n > 1) r[F.posRel] = f(i / (n - 1));
    r[F.posHead] = f(Math.log1p(i));
    r[F.posTail] = f(Math.log1p(n - 1 - i));
    r[F.nLines] = f(Math.log1p(n));
    r[F.ctxChars] = f(Math.log1p(normCtxLen));
    r[F.lenChars] = f(Math.log1p(byteLen(lineNoCR)));
    r[F.lenWords] = f(Math.log1p(fieldsOf(lineNoCR).length));
    r[F.ctxLenRatio] = f(byteLen(lineNoCR) / (meanLineLen + 1.0));
    const mix = charMixFull(trimmed);
    if (mix.total > 0) {
      r[F.alnumFrac] = f(mix.alnum / mix.total);
      r[F.upperFrac] = f(mix.upper / mix.total);
      r[F.digitFrac] = f(mix.digit / mix.total);
      r[F.linePunctFrac] = f(mix.punct / mix.total);
    }
    r[F.indent] = f(Math.log1p(indent[i]));
    if (prevNB[i] >= 0 && !blank[i]) {
      r[F.indentDelta] = f(indent[i] - indent[prevNB[i]]);
    }
    if (nextNB[i] >= 0 && !blank[i] && indent[nextNB[i]] > indent[i]) {
      r[F.blockStart] = 1;
    }
    r[F.qWords] = f(Math.log1p(qWords.length));
    r[F.qTerms] = f(Math.log1p(qTerms.length));
    r[F.qFound] = f(ratio(found, qTerms.length));
    r[F.ctxBm25Max] = f(bmMax);
    r[F.tailCompoundHits] = f(tailHits);
    r[F.exactCaseHits] = f(caseHits);
    r[F.pathBasenameHit] = f(baseHit);
    r[F.identDensity] = f(identifierDensity(line));
    r[F.rareTermCnt] = f(Math.log1p(rareCnt));
  }

  const nbF = Math.max(1, nonBlankCount);
  const bmMean = bmSum / nbF;
  const bmVar = Math.max(0.0, bmSqSum / nbF - bmMean * bmMean);
  const bmStd = Math.sqrt(bmVar);
  const subBmMean = subBmSum / nbF;
  const subBmVar = Math.max(0.0, subBmSqSum / nbF - subBmMean * subBmMean);
  const subBmStd = Math.sqrt(subBmVar);
  const ctxSubBmGini = subBMMax / (subBmMean + 0.1);
  const covMean = covSum / nbF;
  const covVar = Math.max(0.0, covSqSum / nbF - covMean * covMean);
  const covStd = Math.sqrt(covVar);
  const ctxDupFrac = dupLines / nbF;
  const ctxTmplRatio = tmplCount.size / nbF;
  const ctxCodeFrac = codeLines / nbF;
  const ctxDiffFrac = diffLines / nbF;
  const ctxJsonFrac = jsonLines / nbF;
  const ctxErrorFrac = errLines / nbF;
  const ctxGrepFrac = grepLines / nbF;
  const ctxHasGutter = gutterCount / nbF;
  const ctxMeanLen = Math.log1p(meanLineLen);
  const ctxBm25Gini = bmMax / (bmMean + 0.1);

  const paraMax = new Array<number>(n).fill(0);
  for (let i = 0; i < n;) {
    let j = i;
    let best = 0.0;
    while (j < n && !blank[j]) {
      best = Math.max(best, cover[j]);
      j++;
    }
    for (let k = i; k < j; k++) paraMax[k] = best;
    i = Math.max(j, i + 1);
  }

  const byCover = lines.map((_, i) => i);
  const byBM = lines.map((_, i) => i);
  byCover.sort((a, b) => cover[b] - cover[a]);
  byBM.sort((a, b) => bm[b] - bm[a]);

  const feedback = new Array<boolean>(df.length).fill(false);
  let fbSum = 0;
  for (const i of byCover.slice(0, Math.min(3, n))) {
    if (cover[i] === 0) break;
    for (const id of lineTerms[i]) {
      if (!inQuery[id] && !feedback[id] && df[id] <= Math.max(2, Math.floor(n / 50))) {
        feedback[id] = true;
        fbSum += idf[id];
      }
    }
  }
  const fbBM = new Array<boolean>(df.length).fill(false);
  let fbBMSum = 0;
  const isTopBM = new Array<boolean>(n).fill(false);
  const topBM = byBM.slice(0, Math.min(5, n));
  for (let k = 0; k < topBM.length; k++) {
    const i = topBM[k];
    if (bm[i] <= 0) break;
    if (k < 3) isTopBM[i] = true;
    for (const id of lineTerms[i]) {
      if (!inQuery[id] && !fbBM[id] && df[id] <= Math.max(2, Math.floor(n / 40))) {
        fbBM[id] = true;
        fbBMSum += idf[id];
      }
    }
  }
  const fbErr = new Array<boolean>(df.length).fill(false);
  let fbErrSum = 0;
  let errPicked = 0;
  for (let i = 0; i < n; i++) {
    if (!isErrOrFrame[i]) continue;
    errPicked++;
    if (errPicked > 8) break;
    for (const id of lineTerms[i]) {
      if (!fbErr[id] && df[id] >= 2 && df[id] <= Math.max(3, Math.floor(n / 30))) {
        fbErr[id] = true;
        fbErrSum += idf[id];
      }
    }
  }

  const inCompounds = new Set(compounds);
  const hops: string[] = [];
  for (const i of byCover.slice(0, Math.min(3, n))) {
    if (cover[i] === 0) break;
    for (const c of compoundTerms(lines[i])) {
      if (!inCompounds.has(c) && hops.length < MAX_COMPOUNDS) {
        inCompounds.add(c);
        hops.push(c);
      }
    }
  }

  const distErr = nearestProximity(isErrOrFrame);
  const distTopBM = nearestProximity(isTopBM);
  const distDiff = nearestProximity(isDiffChg);

  const blockBMMax = new Array<number>(n).fill(0);
  const blockSubBMMax = new Array<number>(n).fill(0);
  const blockErr = new Array<boolean>(n).fill(false);
  const blockCnt = new Array<number>(n).fill(0);
  const blockLast = new Array<number>(n).fill(0);
  const indentDepth = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    blockLast[i] = i;
    const h = headers[i];
    if (h >= 0) {
      indentDepth[i] = indentDepth[h] + 1;
      blockCnt[h]++;
      blockLast[h] = i;
      const v = ratio(bm[i], bmMax);
      if (v > blockBMMax[h]) blockBMMax[h] = v;
      const sv = ratio(subBM[i], subBMMax);
      if (sv > blockSubBMMax[h]) blockSubBMMax[h] = sv;
      if (isErrOrFrame[i]) blockErr[h] = true;
    }
  }

  const secID = new Array<number>(n).fill(-1);
  const secBM = new Array<number>(n).fill(0);
  const secCnt = new Array<number>(n).fill(0);
  const secLast = new Array<number>(n).fill(0);
  let curSec = -1;
  for (let i = 0; i < n; i++) {
    if (rows[i][F.kHeading] === 1 || rows[i][F.kDiff] === 1 || rows[i][F.kSection] === 1) curSec = i;
    secID[i] = curSec;
    if (curSec >= 0) {
      secCnt[curSec]++;
      secLast[curSec] = i;
      const v = ratio(bm[i], bmMax);
      if (v > secBM[curSec]) secBM[curSec] = v;
    }
  }

  let heading = -1;
  for (let i = 0; i < n; i++) {
    const r = rows[i];
    r[F.ctxDupFrac] = f(ctxDupFrac);
    r[F.ctxTmplRatio] = f(ctxTmplRatio);
    r[F.ctxCodeFrac] = f(ctxCodeFrac);
    r[F.ctxDiffFrac] = f(ctxDiffFrac);
    r[F.ctxJsonFrac] = f(ctxJsonFrac);
    r[F.ctxErrorFrac] = f(ctxErrorFrac);
    r[F.ctxGrepFrac] = f(ctxGrepFrac);
    r[F.ctxHasGutter] = f(ctxHasGutter);
    r[F.ctxMeanLen] = f(ctxMeanLen);
    r[F.ctxBm25Std] = f(bmStd);
    r[F.ctxBm25Gini] = f(ctxBm25Gini);
    r[F.ctxCoverMax] = f(covMaxAll);
    r[F.bm25Zscore] = f((bm[i] - bmMean) / (bmStd + 0.01));
    r[F.subBm25Zscore] = f((subBM[i] - subBmMean) / (subBmStd + 0.01));
    r[F.ctxSubBm25Gini] = f(ctxSubBmGini);
    r[F.coverZscore] = f((cover[i] - covMean) / (covStd + 0.01));
    r[F.indentDepth] = f(Math.log1p(indentDepth[i]));
    r[F.paraCoverMax] = f(paraMax[i]);
    if (heading >= 0) r[F.secCover] = f(cover[heading]);
    if (r[F.kHeading] === 1) heading = i;
    let fb = 0;
    let fbbm = 0;
    let fberr = 0;
    for (const id of lineTerms[i]) {
      if (feedback[id]) fb += idf[id];
      if (fbBM[id]) fbbm += idf[id];
      if (fbErr[id]) fberr += idf[id];
    }
    r[F.prfCover] = f(ratio(fb, fbSum));
    r[F.prfBm25Cover] = f(ratio(fbbm, fbBMSum));
    r[F.prfErrorCover] = f(ratio(fberr, fbErrSum));
    if (hops.length > 0) {
      const lower = lowerLines[i];
      let hits = 0;
      for (const c of hops) {
        if (lower.includes(c)) hits++;
      }
      r[F.prfCompound] = f(hits);
    }
    r[F.distToError] = f(distErr[i]);
    r[F.distToTopBm25] = f(distTopBM[i]);
    r[F.distToDiffChg] = f(distDiff[i]);
    const h = headers[i];
    if (h >= 0) {
      r[F.blockBm25Max] = f(blockBMMax[h]);
      r[F.subBlockBm25Max] = f(blockSubBMMax[h]);
      r[F.blockSizeRel] = f(blockCnt[h] / Math.max(1, n));
      const span = blockLast[h] - h;
      if (span > 0) r[F.posInBlock] = f((i - h) / span);
      if (blockErr[h]) r[F.blockErrorAny] = 1;
    } else {
      r[F.blockBm25Max] = f(blockBMMax[i]);
      r[F.subBlockBm25Max] = f(blockSubBMMax[i]);
      r[F.blockSizeRel] = f(blockCnt[i] / Math.max(1, n));
      if (blockErr[i]) r[F.blockErrorAny] = 1;
    }
    const s = secID[i];
    if (s >= 0) {
      r[F.secBm25Max] = f(secBM[s]);
      r[F.secSizeRel] = f(secCnt[s] / Math.max(1, n));
      const span = secLast[s] - s;
      if (span > 0) r[F.posInSec] = f((i - s) / span);
    }
  }

  const bmRank = rankFrac(bm);
  const subBmRank = rankFrac(subBM);
  const covRank = rankFrac(cover);
  for (let i = 0; i < n; i++) {
    const r = rows[i];
    r[F.bm25Rank] = f(bmRank[i]);
    r[F.subBm25Rank] = f(subBmRank[i]);
    r[F.coverRank] = f(covRank[i]);
    const h = headers[i];
    if (h >= 0) {
      r[F.headerDist] = f(Math.log1p(i - h));
      r[F.headerBm25] = f(ratio(bm[h], bmMax));
      r[F.subHeaderBm25] = f(ratio(subBM[h], subBMMax));
      r[F.headerCover] = f(cover[h]);
    }
    let winBM = 0;
    let winCov = 0;
    for (let j = Math.max(0, i - 2); j <= Math.min(n - 1, i + 2); j++) {
      winBM += ratio(bm[j], bmMax);
      winCov += cover[j];
    }
    r[F.bm25WinSum] = f(winBM);
    r[F.coverWinSum] = f(winCov);
    let nbMax = 0;
    let nbSum = 0;
    let subNbMax = 0;
    let covNb = 0;
    let compNb = 0;
    let cnt = 0;
    for (let j = Math.max(0, i - NEIGHBOUR_SPAN); j <= Math.min(n - 1, i + NEIGHBOUR_SPAN); j++) {
      if (j === i) continue;
      const v = ratio(bm[j], bmMax);
      nbMax = Math.max(nbMax, v);
      nbSum += v;
      subNbMax = Math.max(subNbMax, ratio(subBM[j], subBMMax));
      covNb = Math.max(covNb, cover[j]);
      cnt++;
    }
    for (let j = Math.max(0, i - COMPOUND_SPAN); j <= Math.min(n - 1, i + COMPOUND_SPAN); j++) {
      if (j !== i) compNb = Math.max(compNb, compound[j]);
    }
    let nb5Sum = 0;
    let nb5Err = 0;
    let cnt5 = 0;
    for (let j = Math.max(0, i - WIDE_SPAN); j <= Math.min(n - 1, i + WIDE_SPAN); j++) {
      if (j === i) continue;
      nb5Sum += ratio(bm[j], bmMax);
      if (isErrOrFrame[j]) nb5Err++;
      cnt5++;
    }
    r[F.nbBm25Max] = f(nbMax);
    r[F.subNbBm25Max] = f(subNbMax);
    if (cnt > 0) r[F.nbBm25Mean] = f(nbSum / cnt);
    r[F.nbCoverMax] = f(covNb);
    r[F.nbCompoundMax] = f(compNb);
    if (cnt5 > 0) r[F.nb5Bm25Mean] = f(nb5Sum / cnt5);
    r[F.nb5ErrorCnt] = f(Math.log1p(nb5Err));
    if (i > 0) {
      r[F.prevBm25] = f(ratio(bm[i - 1], bmMax));
      if (blank[i - 1]) r[F.prevBlank] = 1;
    }
    if (i + 1 < n) {
      r[F.nextBm25] = f(ratio(bm[i + 1], bmMax));
      if (blank[i + 1]) r[F.nextBlank] = 1;
    }
  }

  const aux: Stage2Aux = {
    lineTerms,
    df,
    idf,
    inQuery,
    tmplKeys,
    secID,
    headers,
    blank,
  };
  return { lines, rows, aux };
}

/** Section-opening line prefixes (Go: sectionPrefixes in trim.go). */
export const SECTION_PREFIXES: readonly string[] = [
  '# ',
  '## ',
  '### ',
  '#### ',
  '[start of ',
  '==> ',
  'diff --git ',
  'File: ',
];

/** Path-line detector used by shape classification (Go: hasPathLine). */
export function hasPathLine(s: string): boolean {
  const bs = encoder.encode(s);
  for (let i = 1; i + 1 < bs.length; i++) {
    if (bs[i] !== 0x3a || bs[i + 1] < 0x30 || bs[i + 1] > 0x39) continue;
    let j = i;
    while (j > 0 && i - j < 8 && ((bs[j - 1] >= 0x61 && bs[j - 1] <= 0x7a) || (bs[j - 1] >= 0x41 && bs[j - 1] <= 0x5a)))
      j--;
    if (j < i && j >= 2 && bs[j - 1] === 0x2e && bs[j - 2] !== 0x2e && bs[j - 2] !== 0x20) return true;
  }
  return false;
}
const N_FEATURES = 134;
const N_STAGE2_FEATURES = 174;

function buildStage2RowsWithAux(
  lines: string[],
  baseRows: Float32Array[],
  raw1: ArrayLike<number>,
  aux: Stage2Aux | null,
): Float32Array[] {
  const n = lines.length;
  const p1 = new Array<number>(n).fill(0);
  let blank: boolean[];
  let headers: number[];
  let secID: number[];
  let tmplKeys: string[];
  if (aux) {
    blank = aux.blank;
    headers = aux.headers;
    secID = aux.secID;
    tmplKeys = aux.tmplKeys;
  } else {
    blank = new Array<boolean>(n).fill(false);
    const indent = new Array<number>(n).fill(0);
    tmplKeys = new Array<string>(n).fill('');
    secID = new Array<number>(n).fill(-1);
    let curSec = -1;
    for (let i = 0; i < n; i++) {
      const line = lines[i];
      const t = trimSpace(line);
      blank[i] = t === '';
      indent[i] = indentOf(line);
      const tb = trimSpace(stripLineNumberInfo(line).body);
      if (!blank[i]) tmplKeys[i] = template(tb);
      let isSec: boolean;
      if (i < baseRows.length && baseRows[i].length > 25) {
        // fKHeading=23, fKDiff=24, fKSection=25 in stage-1 column order.
        isSec = baseRows[i][23] === 1 || baseRows[i][24] === 1 || baseRows[i][25] === 1;
      } else {
        isSec = hasAnyPrefix(tb, SECTION_PREFIXES) || (byteLen(tb) < 120 && tb.startsWith('[') && tb.endsWith(']'));
      }
      if (isSec) curSec = i;
      secID[i] = curSec;
    }
    headers = blockHeaders(indent, blank);
  }

  let sumP = 0;
  let sqP = 0;
  let maxP = 0;
  let peakIdx = -1;
  let nbCnt = 0;
  let totBytes = 0;
  const nbOrder: number[] = [];
  for (let i = 0; i < n; i++) {
    if (!blank[i]) {
      const pr = 1.0 / (1.0 + goExp(-raw1[i]));
      p1[i] = pr;
      sumP += pr;
      sqP += pr * pr;
      if (pr > maxP || peakIdx < 0) {
        maxP = pr;
        peakIdx = i;
      }
      nbCnt++;
      totBytes += byteLen(trimSuffixCR(lines[i])) + 1;
      nbOrder.push(i);
    }
  }
  const meanP = sumP / Math.max(1, nbCnt);
  const stdP = Math.sqrt(Math.max(0.0, sqP / Math.max(1, nbCnt) - meanP * meanP));
  nbOrder.sort((a, b) => p1[b] - p1[a]);

  let p90 = 0;
  let p50 = 0;
  let top3Mean = 0;
  let top10Val = 0;
  let entropy = 0;
  const cumMassAbove = new Array<number>(n).fill(0);
  const cumBytesAbove = new Array<number>(n).fill(0);
  if (nbOrder.length > 0) {
    const m = nbOrder.length;
    p90 = p1[nbOrder[Math.floor((m - 1) * 0.1)]];
    p50 = p1[nbOrder[Math.floor(m / 2)]];
    const k3 = Math.min(3, m);
    for (let k = 0; k < k3; k++) top3Mean += p1[nbOrder[k]];
    top3Mean /= k3;
    top10Val = p1[nbOrder[Math.min(9, m - 1)]];
    let runMass = 0;
    let runBytes = 0;
    let ent = 0;
    for (let k = 0; k < nbOrder.length; k++) {
      const idx = nbOrder[k];
      if (k > 0 && p1[idx] === p1[nbOrder[k - 1]]) {
        cumMassAbove[idx] = cumMassAbove[nbOrder[k - 1]];
        cumBytesAbove[idx] = cumBytesAbove[nbOrder[k - 1]];
      } else {
        cumMassAbove[idx] = sumP > 0 ? runMass / sumP : 0;
        cumBytesAbove[idx] = totBytes > 0 ? runBytes / totBytes : 0;
      }
      runMass += p1[idx];
      runBytes += byteLen(trimSuffixCR(lines[idx])) + 1;
      if (sumP > 0 && p1[idx] > 0) {
        const q = p1[idx] / sumP;
        ent -= q * Math.log(q);
      }
    }
    if (m > 1) entropy = ent / Math.log(m);
  }

  const ranks = rankFrac(p1);

  const hotThresh = Math.max(0.25, 0.4 * maxP);
  const isHot = new Array<boolean>(n).fill(false);
  for (let i = 0; i < n; i++) {
    if (!blank[i] && p1[i] >= hotThresh) isHot[i] = true;
  }
  const distHot = nearestProximity(isHot);

  const blockMax = new Array<number>(n).fill(0);
  const blockSum = new Array<number>(n).fill(0);
  const blockCnt = new Array<number>(n).fill(0);
  const secMax = new Array<number>(n).fill(0);
  const secSum = new Array<number>(n).fill(0);
  const secCnt = new Array<number>(n).fill(0);
  const tmplMax = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    if (blank[i]) continue;
    const pr = p1[i];
    const h = headers[i];
    if (h >= 0) {
      if (pr > blockMax[h]) blockMax[h] = pr;
      blockSum[h] += pr;
      blockCnt[h]++;
    }
    const s = secID[i];
    if (s >= 0) {
      if (pr > secMax[s]) secMax[s] = pr;
      secSum[s] += pr;
      secCnt[s]++;
    }
    const tk = tmplKeys[i];
    if (tk !== '' && pr > (tmplMax.get(tk) ?? 0)) tmplMax.set(tk, pr);
  }

  const hop2Sum = new Array<number>(n).fill(0);
  const hop2Hits = new Array<number>(n).fill(0);
  let hop2Max = 0;
  if (aux && aux.df.length > 0 && nbOrder.length > 0) {
    let anchorK = Math.min(8, Math.max(3, Math.floor(n / 25)));
    anchorK = Math.min(anchorK, nbOrder.length);
    const anchorMinP = 0.15 * maxP;
    const maxDF = Math.max(3, Math.floor(n / 10));
    const anchorW = new Array<number>(aux.df.length).fill(0);
    let hasAnchorTerm = false;
    for (let k = 0; k < anchorK; k++) {
      const ai = nbOrder[k];
      if (p1[ai] < anchorMinP) break;
      for (const id of aux.lineTerms[ai]) {
        if (!aux.inQuery[id] && aux.df[id] >= 2 && aux.df[id] <= maxDF) {
          const w = p1[ai] * aux.idf[id];
          if (w > anchorW[id]) {
            anchorW[id] = w;
            hasAnchorTerm = true;
          }
        }
      }
    }
    if (hasAnchorTerm) {
      for (let i = 0; i < n; i++) {
        if (blank[i]) continue;
        let s = 0;
        let hits = 0;
        for (const id of aux.lineTerms[i]) {
          if (anchorW[id] > 0) {
            s += anchorW[id];
            hits++;
          }
        }
        hop2Sum[i] = s;
        hop2Hits[i] = hits;
        if (s > hop2Max) hop2Max = s;
      }
    }
  }
  const hop2Norm = new Array<number>(n).fill(0);
  if (hop2Max > 0) {
    for (let i = 0; i < n; i++) hop2Norm[i] = hop2Sum[i] / hop2Max;
  }

  const prefP = new Array<number>(n + 1).fill(0);
  for (let i = 0; i < n; i++) prefP[i + 1] = prefP[i] + p1[i];

  const out: Float32Array[] = [];
  const flat = new Float32Array(n * N_STAGE2_FEATURES);
  const ratio = (a: number, b: number): number => (b <= 0 ? 0 : a / b);
  for (let i = 0; i < n; i++) {
    const r = flat.subarray(i * N_STAGE2_FEATURES, (i + 1) * N_STAGE2_FEATURES);
    r.set(baseRows[i].subarray(0, N_FEATURES), 0);
    const s = r.subarray(N_FEATURES);
    const pr = p1[i];
    s[0] = pr;
    s[1] = raw1[i];
    s[2] = ratio(pr, maxP);
    s[3] = ranks[i];
    s[4] = (pr - meanP) / (stdP + 0.01);
    s[5] = ratio(pr, sumP);
    s[6] = meanP;
    s[7] = maxP;
    s[8] = stdP;
    s[9] = p90;
    let prev1 = 0;
    let next1 = 0;
    if (i >= 1) {
      prev1 = p1[i - 1];
      s[10] = prev1;
    }
    if (i + 1 < n) {
      next1 = p1[i + 1];
      s[11] = next1;
    }
    if (i >= 2) s[12] = p1[i - 2];
    if (i + 2 < n) s[13] = p1[i + 2];
    let nb3Max = 0;
    let nb3Sum = 0;
    let hop2Nb3Max = 0;
    let cnt3 = 0;
    for (let j = Math.max(0, i - 3); j <= Math.min(n - 1, i + 3); j++) {
      if (j === i) continue;
      if (p1[j] > nb3Max) nb3Max = p1[j];
      nb3Sum += p1[j];
      if (hop2Norm[j] > hop2Nb3Max) hop2Nb3Max = hop2Norm[j];
      cnt3++;
    }
    s[14] = nb3Max;
    if (cnt3 > 0) s[15] = nb3Sum / cnt3;
    const h = headers[i];
    if (h >= 0) {
      s[16] = p1[h];
      s[17] = blockMax[h];
    } else {
      s[17] = blockMax[i];
    }
    s[18] = cumMassAbove[i];
    s[19] = cumBytesAbove[i];
    s[20] = entropy;
    s[21] = top3Mean;
    s[22] = pr / (top10Val + 1e-4);
    s[23] = p50;
    s[24] = pr / (p90 + 1e-4);
    s[25] = pr - 0.5 * (prev1 + next1);
    const lo7 = Math.max(0, i - 7);
    const hi7 = Math.min(n - 1, i + 7);
    let nb7Max = 0;
    for (let j = lo7; j <= hi7; j++) {
      if (j !== i && p1[j] > nb7Max) nb7Max = p1[j];
    }
    s[26] = nb7Max;
    const cnt7 = hi7 - lo7;
    if (cnt7 > 0) s[27] = (prefP[hi7 + 1] - prefP[lo7] - pr) / cnt7;
    const lo15 = Math.max(0, i - 15);
    const hi15 = Math.min(n - 1, i + 15);
    const cnt15 = hi15 - lo15;
    if (cnt15 > 0) s[28] = (prefP[hi15 + 1] - prefP[lo15] - pr) / cnt15;
    if (peakIdx >= 0) {
      const d = Math.abs(i - peakIdx);
      s[29] = 1.0 / (1.0 + d);
    }
    s[30] = distHot[i];
    const sc = secID[i];
    if (sc >= 0) {
      s[31] = secMax[sc];
      if (secCnt[sc] > 0) s[32] = secSum[sc] / secCnt[sc];
    }
    if (h >= 0 && blockCnt[h] > 0) {
      s[33] = blockSum[h] / blockCnt[h];
    } else if (blockCnt[i] > 0) {
      s[33] = blockSum[i] / blockCnt[i];
    }
    const tk = tmplKeys[i];
    if (tk !== '') {
      const tm = tmplMax.get(tk) ?? 0;
      s[34] = tm;
      s[35] = pr / (tm + 1e-4);
    }
    s[36] = Math.log1p(hop2Sum[i]);
    s[37] = hop2Norm[i];
    s[38] = Math.log1p(hop2Hits[i]);
    s[39] = hop2Nb3Max;
    out.push(r);
  }
  return out;
}

export { buildStage2RowsWithAux };

/** Augment base rows with the 40 stage-2 columns, no aux reuse (Go: BuildStage2Rows). */
export function buildStage2Rows(lines: string[], baseRows: Float32Array[], raw1: ArrayLike<number>): Float32Array[] {
  return buildStage2RowsWithAux(lines, baseRows, raw1, null);
}
