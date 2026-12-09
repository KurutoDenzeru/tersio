// Unit-granularity score pooling ported from JuliusBrussee/caveman v5.1.0
// engine/trim2/units.go (Apache-2.0): code-unit call-graph propagation and
// boilerplate folding, diff-hunk pooling, and prose-section pooling.
import {
  byteLen,
  compoundTerms,
  exactCaseSymbols,
  stripLineNumberInfo,
  template,
  tokenize,
  trimSpace,
  trimSuffixCR,
  VAGUE_FILLER_WORDS,
} from './features.ts';

export interface CodeUnit {
  start: number;
  end: number;
  name: string;
  isDiff: boolean;
  fileHdr: number;
}

const GO_FUNC_NAME_RE = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[|\()/;
const PY_DEF_NAME_RE = /^(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/;
const JS_FN_NAME_RE =
  /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type)\s+([A-Za-z_$][A-Za-z0-9_$]*)/;
const JS_CONST_NAME_RE =
  /^(?:export\s+)?(?:default\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(|[A-Za-z_$][A-Za-z0-9_$]*\s*=>|function\b|React\.|forwardRef\b|memo\b)/;
const RUST_FN_NAME_RE =
  /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl)\s+([A-Za-z_][A-Za-z0-9_]*)/;
const GO_TYPE_NAME_RE = /^(?:type|var|const)\s+([A-Za-z_][A-Za-z0-9_]*)\b/;
const CSS_RULE_NAME_RE = /^((?:\.|#|::?)[A-Za-z_-][A-Za-z0-9_-]*|@(?:media|keyframes|supports)\s+[^{]+)\s*\{/;
const SQL_DECL_NAME_RE =
  /^(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|POLICY|FUNCTION|VIEW|INDEX|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?|ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?)([A-Za-z_][A-Za-z0-9_."$]*)/i;
const HCL_BLOCK_RE =
  /^(?:resource|data)\s+"[^"]+"\s+"([^"]+)"\s*\{|^(?:module|variable|output|provider)\s+"([^"]+)"\s*\{/;
const IDENT_CALL_RE = /\b([A-Za-z_][A-Za-z0-9_]{3,})\s*\(/g;
const IDENT_WORD_RE = /\b([A-Za-z_][A-Za-z0-9_]{4,})\b/g;

function bodyOf(line: string): string {
  return stripLineNumberInfo(trimSuffixCR(line)).body;
}

export function extractDeclName(tb: string): { name: string; ok: boolean } {
  const hcl = tb.match(HCL_BLOCK_RE);
  if (hcl && hcl.length === 3) {
    if (hcl[1]) return { name: hcl[1], ok: true };
    if (hcl[2]) return { name: hcl[2], ok: true };
  }
  for (const re of [
    GO_FUNC_NAME_RE,
    PY_DEF_NAME_RE,
    JS_FN_NAME_RE,
    JS_CONST_NAME_RE,
    RUST_FN_NAME_RE,
    GO_TYPE_NAME_RE,
    CSS_RULE_NAME_RE,
    SQL_DECL_NAME_RE,
  ]) {
    const m = tb.match(re);
    if (m && m.length === 2) return { name: trimSpace(m[1]), ok: true };
  }
  return { name: '', ok: false };
}

function isSQLDeclHeader(tb: string): boolean {
  return SQL_DECL_NAME_RE.test(tb);
}

/** Top-level declaration spans for source code (Go: segmentCodeUnits). */
export function segmentCodeUnits(
  lines: readonly string[],
  blank: readonly boolean[],
  indent: readonly number[],
): CodeUnit[] {
  const n = lines.length;
  const starts: number[] = [];
  const names: string[] = [];
  const baseIndents: number[] = [];
  for (let i = 0; i < n; i++) {
    if (blank[i]) continue;
    const tb = trimSpace(bodyOf(lines[i]));
    if (indent[i] <= 4) {
      const decl = extractDeclName(tb);
      if (decl.ok) {
        starts.push(i);
        names.push(decl.name);
        baseIndents.push(indent[i]);
      }
    }
  }
  if (starts.length === 0) return [];
  const units: CodeUnit[] = [];
  for (let k = 0; k < starts.length; k++) {
    const s = starts[k];
    let limit = n - 1;
    if (k + 1 < starts.length) limit = starts[k + 1] - 1;
    let end = limit;
    let braceDepth = 0;
    let sawOpenBrace = false;
    const isSQL = isSQLDeclHeader(trimSpace(bodyOf(lines[s])));
    for (let j = s; j <= limit; j++) {
      if (blank[j]) continue;
      const tb = trimSpace(bodyOf(lines[j]));
      if (isSQL) {
        if (tb.endsWith(';')) {
          end = j;
          break;
        }
        continue;
      }
      for (const r of tb) {
        if (r === '{') {
          braceDepth++;
          sawOpenBrace = true;
        } else if (r === '}' && braceDepth > 0) {
          braceDepth--;
        }
      }
      if (sawOpenBrace && braceDepth === 0 && j > s) {
        end = j;
        break;
      }
      if (!sawOpenBrace && j > s && indent[j] <= baseIndents[k]) {
        if (
          !tb.startsWith(')') &&
          !tb.startsWith(']') &&
          !tb.startsWith('}') &&
          !tb.startsWith('elif ') &&
          !tb.startsWith('else:') &&
          !tb.startsWith('except') &&
          !tb.startsWith('finally:') &&
          !tb.startsWith('@')
        ) {
          end = j - 1;
          break;
        }
      }
    }
    while (end > s && blank[end]) end--;
    units.push({ start: s, end, name: names[k], isDiff: false, fileHdr: -1 });
  }
  return units;
}

/** Unified-diff hunks linked to their `diff --git` header (Go: segmentDiffHunks). */
export function segmentDiffHunks(lines: readonly string[]): CodeUnit[] {
  const units: CodeUnit[] = [];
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

function buildWithinFileCallGraph(lines: readonly string[], units: CodeUnit[]): number[][] {
  if (units.length < 2) return [];
  const nameToIdx = new Map<string, number[]>();
  const isFuncDecl = new Array<boolean>(units.length).fill(false);
  for (let ui = 0; ui < units.length; ui++) {
    const u = units[ui];
    if (byteLen(u.name) >= 4) {
      const list = nameToIdx.get(u.name) ?? [];
      list.push(ui);
      nameToIdx.set(u.name, list);
    }
    const bt = trimSpace(bodyOf(lines[u.start]));
    isFuncDecl[ui] =
      GO_FUNC_NAME_RE.test(bt) || PY_DEF_NAME_RE.test(bt) || JS_FN_NAME_RE.test(bt) || RUST_FN_NAME_RE.test(bt);
  }
  const adj: number[][] = units.map(() => []);
  for (let ui = 0; ui < units.length; ui++) {
    const u = units[ui];
    const seen = new Set<number>([ui]);
    for (let i = u.start; i <= u.end; i++) {
      const body = bodyOf(lines[i]);
      for (const m of body.matchAll(IDENT_CALL_RE)) {
        for (const target of nameToIdx.get(m[1]) ?? []) {
          if (!seen.has(target)) {
            seen.add(target);
            adj[ui].push(target);
          }
        }
      }
      for (const m of body.matchAll(IDENT_WORD_RE)) {
        for (const target of nameToIdx.get(m[1]) ?? []) {
          if (!isFuncDecl[target] && !seen.has(target)) {
            seen.add(target);
            adj[ui].push(target);
          }
        }
      }
    }
  }
  return adj;
}

function normalizeUnitTemplate(unitLines: readonly string[], selfName: string): string {
  let out = '';
  for (const raw of unitLines) {
    let tb = trimSpace(bodyOf(raw));
    if (tb === '') continue;
    if (selfName !== '' && byteLen(selfName) >= 3) tb = tb.replaceAll(selfName, '<SELF>');
    let inDigits = false;
    for (const r of tb) {
      if (r >= '0' && r <= '9') {
        if (!inDigits) {
          out += '#';
          inDigits = true;
        }
        continue;
      }
      inDigits = false;
      out += r;
    }
    out += '\n';
  }
  return out;
}

/** Code-unit pooling: propagate hot-unit relevance, fold boilerplate and cold units. */
export function applyCodeUnitPooling(
  lines: readonly string[],
  scores: number[],
  blank: readonly boolean[],
  indent: readonly number[],
  query: string,
): number[] {
  const units = segmentCodeUnits(lines, blank, indent);
  if (units.length === 0) return scores;
  const n = scores.length;
  const out = [...scores];

  const qSyms = exactCaseSymbols(query);
  const qComps = compoundTerms(query);
  const { words: qWords } = tokenize(query);
  const qWordSet = new Set<string>();
  for (const w of qWords) {
    if (byteLen(w) >= 4) qWordSet.add(w);
  }
  const qLower = query.toLowerCase();
  const unitDirectlyNamed = new Array<boolean>(units.length).fill(false);
  for (let ui = 0; ui < units.length; ui++) {
    const u = units[ui];
    const cleanName = u.name.replace(/^[.#:]+/, '');
    if (byteLen(cleanName) < 4) {
      if (
        u.name.startsWith(':root') &&
        (qLower.includes('var(--') || qLower.includes(':root') || qLower.includes('token'))
      ) {
        unitDirectlyNamed[ui] = true;
      }
      continue;
    }
    const lowName = cleanName.toLowerCase();
    if (qWordSet.has(lowName) || qLower.includes(u.name.toLowerCase())) {
      unitDirectlyNamed[ui] = true;
      continue;
    }
    for (const s of qSyms) {
      if (s === u.name || s === cleanName) {
        unitDirectlyNamed[ui] = true;
        break;
      }
    }
  }

  const unitTmpl: string[] = [];
  const tmplFreq = new Map<string, number>();
  const symUnitFreq = new Map<string, number>();
  const compUnitFreq = new Map<string, number>();
  for (let ui = 0; ui < units.length; ui++) {
    const u = units[ui];
    const tmpl = normalizeUnitTemplate(lines.slice(u.start, u.end + 1), u.name);
    unitTmpl.push(tmpl);
    if (tmpl !== '') tmplFreq.set(tmpl, (tmplFreq.get(tmpl) ?? 0) + 1);
    const seenS = new Set<string>();
    const seenC = new Set<string>();
    for (let i = u.start; i <= u.end; i++) {
      if (blank[i]) continue;
      const ln = lines[i];
      for (const s of qSyms) {
        if (!seenS.has(s) && ln.includes(s)) {
          seenS.add(s);
          symUnitFreq.set(s, (symUnitFreq.get(s) ?? 0) + 1);
        }
      }
      if (qComps.length > 0) {
        const low = ln.toLowerCase();
        for (const c of qComps) {
          if (!seenC.has(c) && low.includes(c)) {
            seenC.add(c);
            compUnitFreq.set(c, (compUnitFreq.get(c) ?? 0) + 1);
          }
        }
      }
    }
  }
  const rareCap = 3;

  const unitHasPin = new Array<boolean>(units.length).fill(false);
  const isBoilerplateCluster = new Array<boolean>(units.length).fill(false);
  for (let ui = 0; ui < units.length; ui++) {
    const u = units[ui];
    if (unitDirectlyNamed[ui]) {
      unitHasPin[ui] = true;
    } else {
      for (let i = u.start; i <= u.end && !unitHasPin[ui]; i++) {
        if (blank[i]) continue;
        const ln = lines[i];
        for (const s of qSyms) {
          if ((symUnitFreq.get(s) ?? 0) <= rareCap && ln.includes(s)) {
            unitHasPin[ui] = true;
            break;
          }
        }
        if (!unitHasPin[ui] && qComps.length > 0) {
          const low = ln.toLowerCase();
          for (const c of qComps) {
            if ((compUnitFreq.get(c) ?? 0) <= rareCap && low.includes(c)) {
              unitHasPin[ui] = true;
              break;
            }
          }
        }
      }
    }
    if (units.length >= 6 && (tmplFreq.get(unitTmpl[ui]) ?? 0) >= 4 && !unitHasPin[ui]) {
      isBoilerplateCluster[ui] = true;
    }
  }

  for (let ui = 0; ui < units.length; ui++) {
    if (!isBoilerplateCluster[ui]) continue;
    const u = units[ui];
    for (let i = u.start; i <= u.end; i++) {
      if (!blank[i]) out[i] = Math.min(out[i] * 0.04, 0.008);
    }
  }

  let globalMax = 0;
  for (let i = 0; i < n; i++) {
    if (!blank[i] && out[i] > globalMax) globalMax = out[i];
  }
  if (globalMax <= 0.05) return out;

  const unitPeak = new Array<number>(units.length).fill(0);
  const unitMean = new Array<number>(units.length).fill(0);
  for (let ui = 0; ui < units.length; ui++) {
    const u = units[ui];
    let mx = 0;
    let sum = 0;
    let cnt = 0;
    let docStart = u.start;
    for (let d = u.start - 1; d >= 0 && u.start - d <= 8; d--) {
      if (blank[d]) break;
      const tb = trimSpace(bodyOf(lines[d]));
      if (
        tb.startsWith('//') ||
        tb.startsWith('#') ||
        tb.startsWith('/*') ||
        tb.startsWith('*') ||
        tb.startsWith('--')
      ) {
        docStart = d;
      } else {
        break;
      }
    }
    for (let i = docStart; i < u.start; i++) {
      if (!blank[i] && out[i] > mx) mx = out[i];
    }
    for (let i = u.start; i <= u.end; i++) {
      if (blank[i]) continue;
      if (out[i] > mx) mx = out[i];
      sum += out[i];
      cnt++;
    }
    if (unitDirectlyNamed[ui] && mx < 0.78 * globalMax) mx = 0.78 * globalMax;
    unitPeak[ui] = mx;
    if (cnt > 0) unitMean[ui] = sum / cnt;
  }

  const adj = buildWithinFileCallGraph(lines, units);
  const propagated = new Array<number>(units.length).fill(0);
  if (adj.length > 0) {
    const hotThresh = Math.max(0.08, 0.58 * globalMax);
    for (let hop = 0; hop < 2; hop++) {
      const decay = hop === 1 ? 0.6 : 0.74;
      const prev = units.map((_, ui) => Math.max(unitPeak[ui], propagated[ui]));
      for (let ui = 0; ui < adj.length; ui++) {
        const src = prev[ui];
        if (src < hotThresh) continue;
        for (const ci of adj[ui]) {
          const cand = src * decay;
          if (cand > propagated[ci]) propagated[ci] = cand;
        }
      }
    }
    for (let ui = 0; ui < units.length; ui++) {
      const bonus = propagated[ui];
      if (bonus <= 0) continue;
      const u = units[ui];
      const uLen = u.end - u.start + 1;
      if (uLen > 65) continue;
      for (let i = u.start; i <= u.end; i++) {
        if (blank[i]) continue;
        const floor = i === u.start ? bonus * 0.72 : bonus * 0.55;
        if (floor > out[i]) out[i] = floor;
      }
      if (bonus > unitPeak[ui]) unitPeak[ui] = bonus;
    }
  }

  const hotUnitThresh = Math.max(0.08, 0.62 * globalMax);
  const hotUnit = new Array<boolean>(units.length).fill(false);
  for (let ui = 0; ui < units.length; ui++) {
    const u = units[ui];
    if (isBoilerplateCluster[ui] && propagated[ui] <= 0) continue;
    const uLen = u.end - u.start + 1;
    if (!unitDirectlyNamed[ui] && unitPeak[ui] < hotUnitThresh) continue;
    const strength = unitPeak[ui];
    if (!unitDirectlyNamed[ui] && unitMean[ui] < 0.15 * globalMax && strength < 0.72 * globalMax) continue;
    hotUnit[ui] = true;
    if (uLen <= 85) {
      const scale = uLen > 55 ? 0.45 : 0.52;
      const bodyFloor = Math.min(0.55, scale * strength);
      const sigFloor = Math.min(0.75, 0.72 * strength);
      for (let i = u.start; i <= u.end; i++) {
        if (blank[i]) continue;
        const target = i === u.start ? sigFloor : bodyFloor;
        if (target > out[i]) out[i] = target;
      }
    } else if (uLen <= 160) {
      const sigFloor = Math.min(0.75, 0.68 * strength);
      if (sigFloor > out[u.start]) out[u.start] = sigFloor;
      const winFloor = Math.min(0.48, 0.42 * strength);
      const subThresh = 0.3 * strength;
      const anchors: number[] = [];
      for (let i = u.start; i <= u.end; i++) {
        if (!blank[i] && out[i] >= subThresh) anchors.push(i);
      }
      for (const a of anchors) {
        for (let j = Math.max(u.start, a - 3); j <= Math.min(u.end, a + 3); j++) {
          if (!blank[j] && winFloor > out[j]) out[j] = winFloor;
        }
      }
    }
  }

  if (units.length >= 6 && globalMax >= 0.12) {
    const coldCutoff = 0.42 * globalMax;
    for (let ui = 0; ui < units.length; ui++) {
      const u = units[ui];
      if (
        isBoilerplateCluster[ui] ||
        hotUnit[ui] ||
        propagated[ui] > 0 ||
        unitHasPin[ui] ||
        unitPeak[ui] >= coldCutoff
      ) {
        continue;
      }
      for (let i = u.start; i <= u.end; i++) {
        if (!blank[i]) out[i] *= 0.22;
      }
    }
  }
  return out;
}

/** Diff-hunk pooling: fold repetitive and cold hunks, lift the hot hunk intact. */
export function applyDiffUnitPooling(
  lines: readonly string[],
  scores: number[],
  blank: readonly boolean[],
  query: string,
): number[] {
  const hunks = segmentDiffHunks(lines);
  if (hunks.length < 2) return scores;
  const n = scores.length;
  const out = [...scores];
  const hunkTmpl: string[] = [];
  const tmplFreq = new Map<string, number>();
  const hunkPeak = new Array<number>(hunks.length).fill(0);
  const qLower = query.toLowerCase();
  const hunkFileNamed = new Array<boolean>(hunks.length).fill(false);
  let globalMax = 0;
  for (let hi = 0; hi < hunks.length; hi++) {
    const hk = hunks[hi];
    const tmpl = normalizeUnitTemplate(lines.slice(hk.start, hk.end + 1), '');
    hunkTmpl.push(tmpl);
    if (tmpl !== '') tmplFreq.set(tmpl, (tmplFreq.get(tmpl) ?? 0) + 1);
    if (hk.fileHdr >= 0 && hk.fileHdr < n) {
      const hdr = lines[hk.fileHdr].toLowerCase();
      const idx = hdr.lastIndexOf('/');
      if (idx >= 0) {
        const base =
          trimSpace(hdr.slice(idx + 1))
            .split(/[\p{White_Space}]+/u)
            .filter(Boolean)[0] ?? '';
        if (byteLen(base) >= 4 && qLower.includes(base)) hunkFileNamed[hi] = true;
      }
    }
    let mx = 0;
    for (let i = hk.start; i <= hk.end && i < n; i++) {
      if (blank[i]) continue;
      const tb = trimSpace(trimSuffixCR(lines[i]));
      if (tb.startsWith('diff --git ') || tb.startsWith('--- ') || tb.startsWith('+++ ') || tb.startsWith('index ')) {
        continue;
      }
      if (out[i] > mx) mx = out[i];
    }
    hunkPeak[hi] = mx;
    if (mx > globalMax) globalMax = mx;
  }
  if (globalMax <= 0.05) return out;

  const hotThresh = Math.max(0.1, 0.55 * globalMax);
  const coldCutoff = 0.42 * globalMax;
  for (let hi = 0; hi < hunks.length; hi++) {
    const hk = hunks[hi];
    const isRepetitive =
      hunks.length >= 4 &&
      (tmplFreq.get(hunkTmpl[hi]) ?? 0) >= 3 &&
      !hunkFileNamed[hi] &&
      hunkPeak[hi] < 0.7 * globalMax;
    const isCold = !hunkFileNamed[hi] && hunkPeak[hi] < coldCutoff;
    if (isRepetitive || isCold) {
      let lo = hk.start;
      if (hk.fileHdr >= 0 && hk.fileHdr < lo) lo = hk.fileHdr;
      for (let i = lo; i <= hk.end && i < n; i++) {
        if (!blank[i]) {
          if (isRepetitive) out[i] = Math.min(out[i] * 0.04, 0.008);
          else out[i] *= 0.12;
        }
      }
      continue;
    }
    if (hunkFileNamed[hi] || hunkPeak[hi] >= hotThresh) {
      const hkLen = hk.end - hk.start + 1;
      if (hkLen <= 80) {
        const floor = Math.min(0.6, Math.max(0.35, 0.55 * hunkPeak[hi]));
        for (let i = hk.start; i <= hk.end && i < n; i++) {
          if (!blank[i] && out[i] < floor) out[i] = floor;
        }
        if (hk.fileHdr >= 0 && hk.fileHdr < n && out[hk.fileHdr] < 0.65) out[hk.fileHdr] = 0.65;
      }
    }
  }
  return out;
}

interface ProseSec {
  start: number;
  end: number;
  level: number;
}

/** Prose-section pooling: fold boilerplate sections, lift matched heading leads. */
export function applyProseSectionPooling(
  lines: readonly string[],
  scores: number[],
  blank: readonly boolean[],
  query: string,
): number[] {
  const n = lines.length;
  if (n < 8) return scores;
  const starts: number[] = [];
  for (let i = 0; i < n; i++) {
    if (blank[i]) continue;
    const tb = trimSpace(bodyOf(lines[i]));
    if (tb.startsWith('#') && tb.replace(/^#+/, '').startsWith(' ')) starts.push(i);
  }
  if (starts.length < 2) return scores;
  const secs: ProseSec[] = [];
  for (let k = 0; k < starts.length; k++) {
    const s = starts[k];
    let end = n - 1;
    if (k + 1 < starts.length) end = starts[k + 1] - 1;
    while (end > s && blank[end]) end--;
    const tb = trimSpace(bodyOf(lines[s]));
    const lvl = tb.length - tb.replace(/^#+/, '').length;
    secs.push({ start: s, end, level: lvl });
  }

  const out = [...scores];

  const lineTmpl = new Array<string>(n).fill('');
  const lineTmplFreq = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    if (blank[i]) continue;
    const tb = trimSpace(bodyOf(lines[i]));
    if (byteLen(tb) < 70 || tb.startsWith('#') || tb.startsWith('- ') || tb.startsWith('* ')) continue;
    const tk = template(tb);
    lineTmpl[i] = tk;
    lineTmplFreq.set(tk, (lineTmplFreq.get(tk) ?? 0) + 1);
  }
  const isRepetitiveLine = new Array<boolean>(n).fill(false);
  for (let i = 0; i < n; i++) {
    if (lineTmpl[i] !== '' && (lineTmplFreq.get(lineTmpl[i]) ?? 0) >= 5) {
      isRepetitiveLine[i] = true;
      out[i] = Math.min(out[i] * 0.08, 0.009);
    }
  }

  const secTmpl = new Array<string>(secs.length).fill('');
  const secTmplFreq = new Map<string, number>();
  const qSyms = exactCaseSymbols(query);
  const qComps = compoundTerms(query);
  for (let si = 0; si < secs.length; si++) {
    const s = secs[si];
    if (s.level === 1 && s.end === s.start) continue;
    const t = normalizeUnitTemplate(lines.slice(s.start, s.end + 1), '');
    secTmpl[si] = t;
    if (t !== '') secTmplFreq.set(t, (secTmplFreq.get(t) ?? 0) + 1);
  }

  const symFreq = new Map<string, number>();
  const compFreq = new Map<string, number>();
  for (const s of secs) {
    const seenS = new Set<string>();
    const seenC = new Set<string>();
    for (let i = s.start; i <= s.end; i++) {
      if (blank[i]) continue;
      const ln = lines[i];
      for (const sym of qSyms) {
        if (!seenS.has(sym) && ln.includes(sym)) {
          seenS.add(sym);
          symFreq.set(sym, (symFreq.get(sym) ?? 0) + 1);
        }
      }
      const low = ln.toLowerCase();
      for (const c of qComps) {
        if (!seenC.has(c) && low.includes(c)) {
          seenC.add(c);
          compFreq.set(c, (compFreq.get(c) ?? 0) + 1);
        }
      }
    }
  }

  const isBoilerplateSec = new Array<boolean>(secs.length).fill(false);
  let boilerplateSecCnt = 0;
  let contentSecCnt = 0;
  for (let si = 0; si < secs.length; si++) {
    const s = secs[si];
    if (s.level === 1 && s.end === s.start) continue;
    contentSecCnt++;
    let hasRarePin = false;
    for (let i = s.start; i <= s.end && !hasRarePin; i++) {
      if (blank[i]) continue;
      const ln = lines[i];
      for (const sym of qSyms) {
        if ((symFreq.get(sym) ?? 0) <= 3 && ln.includes(sym)) {
          hasRarePin = true;
          break;
        }
      }
      if (!hasRarePin && qComps.length > 0) {
        const low = ln.toLowerCase();
        for (const c of qComps) {
          if ((compFreq.get(c) ?? 0) <= 3 && low.includes(c)) {
            hasRarePin = true;
            break;
          }
        }
      }
    }
    if (secTmpl[si] !== '' && (secTmplFreq.get(secTmpl[si]) ?? 0) >= 4 && !hasRarePin) {
      isBoilerplateSec[si] = true;
      boilerplateSecCnt++;
      for (let i = s.start; i <= s.end; i++) {
        if (!blank[i]) out[i] = Math.min(out[i] * 0.04, 0.008);
      }
    }
  }

  const { words: qWords } = tokenize(query);
  const qInfoWords = new Set<string>();
  const addInfoWord = (w: string): void => {
    if (byteLen(w) >= 3 && VAGUE_FILLER_WORDS[w] !== true) qInfoWords.add(w);
  };
  for (const w of qWords) {
    addInfoWord(w);
    if (/[_-]/.test(w)) {
      for (const part of w.split(/[_-]/).filter(Boolean)) addInfoWord(part);
    }
  }
  const hdrWordDocFreq = new Map<string, number>();
  const hdrTokens: string[][] = [];
  for (const s of secs) {
    const { words: ws } = tokenize(bodyOf(lines[s.start]));
    hdrTokens.push(ws);
    const seen = new Set<string>();
    for (const w of ws) {
      if (!seen.has(w)) {
        seen.add(w);
        hdrWordDocFreq.set(w, (hdrWordDocFreq.get(w) ?? 0) + 1);
      }
    }
  }
  const hdrRareCap = Math.max(2, Math.floor(secs.length / 5));

  let globalMax = 0;
  for (let i = 0; i < n; i++) {
    if (!blank[i] && out[i] > globalMax) globalMax = out[i];
  }
  if (globalMax <= 0.04) return out;

  const mostlyBoilerplate = contentSecCnt >= 6 && boilerplateSecCnt * 2 >= contentSecCnt;
  for (let si = 0; si < secs.length; si++) {
    const s = secs[si];
    if (isBoilerplateSec[si] || (s.level === 1 && s.end === s.start)) continue;
    const hdrScore = out[s.start];
    let secPeak = hdrScore;
    for (let i = s.start; i <= s.end; i++) {
      if (!blank[i] && out[i] > secPeak) secPeak = out[i];
    }
    let rareHdrHits = 0;
    const seenHit = new Set<string>();
    for (const w of hdrTokens[si]) {
      if (qInfoWords.has(w) && !seenHit.has(w) && (hdrWordDocFreq.get(w) ?? 0) <= hdrRareCap) {
        seenHit.add(w);
        rareHdrHits++;
      }
    }
    const isUniqueAnomaly =
      mostlyBoilerplate && secTmpl[si] !== '' && (secTmplFreq.get(secTmpl[si]) ?? 0) === 1 && s.end - s.start + 1 <= 18;
    const isHotSec = hdrScore >= 0.3 * globalMax || secPeak >= 0.45 * globalMax || rareHdrHits >= 2;
    if (!isHotSec && !isUniqueAnomaly) continue;
    const strength = Math.max(secPeak, 0.58 * globalMax);
    const hdrFloor = Math.min(0.75, Math.max(0.42, 0.72 * strength));
    if (hdrFloor > out[s.start]) out[s.start] = hdrFloor;
    const bodyFloor = Math.min(0.55, Math.max(0.34, 0.52 * strength));
    let lifted = 0;
    for (let i = s.start + 1; i <= s.end && lifted < 10; i++) {
      if (blank[i] || isRepetitiveLine[i]) continue;
      if (out[i] < bodyFloor) out[i] = bodyFloor;
      lifted++;
    }
  }
  return out;
}
