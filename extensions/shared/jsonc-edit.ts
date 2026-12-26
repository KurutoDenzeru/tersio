// Comment-preserving edits for a `.jsonc` file. A JSON.parse round-trip flattens every comment and
// every trailing comma, so one key is spliced in place instead, and a shape the scanner cannot follow
// returns null rather than writing something worse.

/** The end of a JSON string that starts at `start`, or -1 when it never closes. */
function skipString(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '"') return i + 1;
  }
  return -1;
}

/** The index just past the comment that starts at `start`, or -1 for an unterminated block. */
function skipComment(text: string, start: number): number {
  if (text[start + 1] === '/') {
    const nl = text.indexOf('\n', start);
    return nl < 0 ? text.length : nl + 1;
  }
  const end = text.indexOf('*/', start + 2);
  return end < 0 ? -1 : end + 2;
}

/** Where the last top-level occurrence of a key sits, scanning past strings and comments. */
export function findTopLevelKey(text: string, key: string): { keyStart: number; valueStart: number } | null {
  return findKeyWithin(text, 0, text.length, key, 1);
}

/** The same scan for one object's own keys, which sit at `depth` from the root. */
function findKeyWithin(
  text: string,
  from: number,
  to: number,
  key: string,
  depth = 1,
): { keyStart: number; valueStart: number } | null {
  let level = depth - 1;
  let found: { keyStart: number; valueStart: number } | null = null;
  for (let i = from; i < to;) {
    const char = text[i]!;
    if (char === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      i = skipComment(text, i);
      if (i < 0) return null;
      continue;
    }
    if (char === '"') {
      const end = skipString(text, i);
      if (end < 0) return null;
      if (
        level === 1 &&
        (text.slice(i + 1, end - 1) === key ||
          (text.slice(i + 1, end - 1).includes('\\') &&
            (() => {
              try {
                return JSON.parse(text.slice(i, end)) === key;
              } catch {
                return false;
              }
            })()))
      ) {
        let at = end;
        const skipTrivia = (): boolean => {
          while (at < to) {
            if (/\s/.test(text[at]!)) at++;
            else if (text[at] === '/' && (text[at + 1] === '/' || text[at + 1] === '*')) {
              at = skipComment(text, at);
              if (at < 0) return false;
            } else break;
          }
          return true;
        };
        if (!skipTrivia()) return null;
        if (text[at] === ':') {
          at++;
          if (!skipTrivia()) return null;
          found = { keyStart: i, valueStart: at };
        }
      }
      i = end;
      continue;
    }
    if (char === '{' || char === '[') level++;
    else if (char === '}' || char === ']') level--;
    i++;
  }
  return found;
}

/** The index where the value starting at `start` ends, so a replacement can replace exactly it. */
function valueEnd(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length;) {
    const char = text[i]!;
    if (char === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      i = skipComment(text, i);
      if (i < 0) return -1;
      continue;
    }
    if (char === '"') {
      const end = skipString(text, i);
      if (end < 0) return -1;
      i = end;
      continue;
    }
    if (depth === 0 && /\s/.test(char)) return i;
    if (char === '{' || char === '[') {
      depth++;
      i++;
      continue;
    }
    if (char === '}' || char === ']') {
      if (depth === 0) return i;
      depth--;
      i++;
      continue;
    }
    if (char === ',' && depth === 0) return i;
    i++;
  }
  return -1;
}

/** Everything from the value's end to `end`, keeping a comment that sat beside the old value. */
function keepComment(text: string, valueStart: number, end: number): string {
  const at = trailingComment(text, valueStart, end);
  return at < 0 ? text.slice(end) : ` ${text.slice(at)}`;
}

/** The index of a trailing comment inside a value's span, or -1 when there is none to keep. */
function trailingComment(text: string, from: number, to: number): number {
  let depth = 0;
  for (let i = from; i < to;) {
    const char = text[i]!;
    if (char === '"') {
      const end = skipString(text, i);
      if (end < 0) return -1;
      i = end;
      continue;
    }
    if (char === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      if (depth === 0) return i;
      const end = skipComment(text, i);
      if (end < 0) return -1;
      i = end;
      continue;
    }
    if (char === '{' || char === '[') depth++;
    else if (char === '}' || char === ']') depth--;
    i++;
  }
  return -1;
}

/** The indentation of the line the key starts on, so a rewritten value keeps its column. */
function indentAt(text: string, index: number): string {
  const lineStart = text.lastIndexOf('\n', index) + 1;
  return /^\s*/.exec(text.slice(lineStart, index))?.[0] ?? '';
}

function indentBody(text: string, keyIndex: number, body: string): string {
  const pad = indentAt(text, keyIndex);
  return body
    .split('\n')
    .map((line, n) => (n === 0 ? line : pad + line))
    .join('\n');
}

/** Cuts one key and its value, taking the comma that separated it so no stray `,` is left behind. */
function removeKey(text: string, found: { keyStart: number; valueStart: number }): string | null {
  const end = valueEnd(text, found.valueStart);
  if (end < 0) return null;
  let before = found.keyStart - 1;
  while (before >= 0 && /\s/.test(text[before]!)) before--;
  if (text[before] === ',') return text.slice(0, before) + text.slice(end);
  let after = end;
  while (after < text.length && /\s/.test(text[after]!)) after++;
  return text.slice(0, found.keyStart) + text.slice(text[after] === ',' ? after + 1 : end);
}

/**
 * Rewrites one top-level key in place, so a `.jsonc` keeps its comments and layout that a
 * JSON.parse round-trip would drop. Null means the text could not be scanned and nothing was written.
 */
export function spliceTopLevelKey(text: string, key: string, value: unknown): string | null {
  const found = findTopLevelKey(text, key);
  if (found) {
    const end = valueEnd(text, found.valueStart);
    if (end < 0) return null;
    return `${text.slice(0, found.valueStart)}${indentBody(text, found.keyStart, JSON.stringify(value, null, 2))}${keepComment(text, found.valueStart, end)}`;
  }
  // No key yet: insert it right after the root brace, where a comment above the first property
  // can never end up between the brace and the comma.
  let open = 0;
  while (open < text.length && text[open] !== '{') {
    if (text[open] === '/' && (text[open + 1] === '/' || text[open + 1] === '*')) {
      open = skipComment(text, open);
      if (open < 0) return null;
      continue;
    }
    open++;
  }
  if (open >= text.length) return null;
  let after = open + 1;
  while (after < text.length && /\s/.test(text[after]!)) after++;
  let empty = text[after] === '}';
  if (!empty && text[after] === '/' && (text[after + 1] === '/' || text[after + 1] === '*')) {
    const jump = skipComment(text, after);
    if (jump < 0) return null;
    let probe = jump;
    while (probe < text.length && /\s/.test(text[probe]!)) probe++;
    empty = text[probe] === '}';
  }
  const pad = `${indentAt(text, open)}  `;
  const body = JSON.stringify(value, null, 2)
    .split('\n')
    .map((line, n) => (n === 0 ? line : pad + line))
    .join('\n');
  const block = `${JSON.stringify(key)}: ${body}`;
  return `${text.slice(0, open + 1)}\n${pad}${block}${empty ? '' : ','}${text.slice(open + 1)}`;
}

/**
 * Adds, replaces, or removes one entry inside an object key, touching nothing else in the file.
 * A null value removes the entry; a missing entry is not an error, so a re-run stays quiet.
 */
export function spliceNestedKey(text: string, outer: string, inner: string, value: unknown): string | null {
  const container = findTopLevelKey(text, outer);
  if (!container) return null;
  if (text[container.valueStart] !== '{') return null;
  const containerEnd = valueEnd(text, container.valueStart);
  if (containerEnd < 0) return null;
  const found = findKeyWithin(text, container.valueStart + 1, containerEnd, inner, 2);
  if (value === null) return found ? removeKey(text, found) : text;
  const body = JSON.stringify(value, null, 2);
  if (found) {
    const end = valueEnd(text, found.valueStart);
    if (end < 0) return null;
    return `${text.slice(0, found.valueStart)}${indentBody(text, found.keyStart, body)}${keepComment(text, found.valueStart, end)}`;
  }
  const pad = `${indentAt(text, container.keyStart)}  `;
  let first = container.valueStart + 1;
  while (first < containerEnd) {
    if (/\s/.test(text[first]!)) first++;
    else if (text[first] === '/' && (text[first + 1] === '/' || text[first + 1] === '*')) {
      first = skipComment(text, first);
      if (first < 0) return null;
    } else break;
  }
  const empty = text[first] === '}';
  const block = `${JSON.stringify(inner)}: ${body
    .split('\n')
    .map((line, n) => (n === 0 ? line : pad + line))
    .join('\n')}`;
  return `${text.slice(0, container.valueStart + 1)}\n${pad}${block}${empty ? '' : ','}${text.slice(container.valueStart + 1)}`;
}

function findPath(text: string, keys: string[]): { keyStart: number; valueStart: number } | null {
  if (keys.length === 0) return null;
  let target = findTopLevelKey(text, keys[0]!);
  if (!target) return null;
  for (const key of keys.slice(1)) {
    if (text[target.valueStart] !== '{') return null;
    const containerEnd = valueEnd(text, target.valueStart);
    if (containerEnd < 0) return null;
    target = findKeyWithin(text, target.valueStart + 1, containerEnd, key, 2);
    if (!target) return null;
  }
  return target;
}

/**
 * Replace the value at a dotted path that already exists, leaving everything else in the file alone.
 * Null means a level was missing or the shape could not be followed, so nothing is written.
 */
export function splicePath(text: string, keys: string[], value: unknown): string | null {
  const target = findPath(text, keys);
  if (!target) return null;
  const end = valueEnd(text, target.valueStart);
  if (end < 0) return null;
  return `${text.slice(0, target.valueStart)}${indentBody(text, target.keyStart, JSON.stringify(value, null, 2))}${keepComment(text, target.valueStart, end)}`;
}

/** Edit the last string of an existing array without removing its comments. */
export function spliceStringArrayTail(
  text: string,
  keys: string[],
  previous: string | null,
  next: string,
): string | null {
  const target = findPath(text, keys);
  if (!target || text[target.valueStart] !== '[') return null;
  let at = target.valueStart + 1;
  let lastStart = -1;
  let lastEnd = -1;
  while (at < text.length && text[at] !== ']') {
    if (/\s/.test(text[at]!)) at++;
    else if (text[at] === '/' && (text[at + 1] === '/' || text[at + 1] === '*')) {
      at = skipComment(text, at);
      if (at < 0) return null;
    } else if (text[at] === ',') at++;
    else if (text[at] === '"') {
      lastStart = at;
      lastEnd = skipString(text, at);
      if (lastEnd < 0) return null;
      at = lastEnd;
    } else return null;
  }
  if (text[at] !== ']' || lastStart < 0) return null;
  if (previous === null) return `${text.slice(0, lastEnd)}, ${JSON.stringify(next)}${text.slice(lastEnd)}`;
  try {
    if (JSON.parse(text.slice(lastStart, lastEnd)) !== previous) return null;
  } catch {
    return null;
  }
  return `${text.slice(0, lastStart)}${JSON.stringify(next)}${text.slice(lastEnd)}`;
}

/**
 * Rewrites the head of a string array, keeping its longest common tail verbatim, so the flags a
 * caller appended (and the comments between them) survive a repoint.
 * Null when the path is missing or is not an array of strings.
 */
export function spliceStringArrayPrefix(text: string, keys: string[], values: string[]): string | null {
  const target = findPath(text, keys);
  if (!target || text[target.valueStart] !== '[') return null;
  const spans: Array<[number, number]> = [];
  let at = target.valueStart + 1;
  let close = -1;
  while (at < text.length) {
    const c = text[at]!;
    if (/\s/.test(c)) at++;
    else if (c === '/' && (text[at + 1] === '/' || text[at + 1] === '*')) {
      at = skipComment(text, at);
      if (at < 0) return null;
    } else if (c === ',') at++;
    else if (c === '"') {
      const end = skipString(text, at);
      if (end < 0) return null;
      spans.push([at, end]);
      at = end;
    } else if (c === ']') {
      close = at;
      break;
    } else return null;
  }
  if (close < 0) return null;
  let keep = 0;
  while (keep < spans.length && keep < values.length) {
    const [start, end] = spans[spans.length - 1 - keep]!;
    try {
      if (JSON.parse(text.slice(start, end)) !== values[values.length - 1 - keep]) break;
    } catch {
      return null;
    }
    keep++;
  }
  if (keep === 0) {
    // No shared tail to keep: with equal lengths nothing shifts, so replace element by element and
    // the comments between the elements stay where they are.
    if (spans.length !== values.length) return splicePath(text, keys, values);
    let out = text;
    for (let i = spans.length - 1; i >= 0; i--) {
      const [start, end] = spans[i]!;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text.slice(start, end));
      } catch {
        return null;
      }
      if (parsed === values[i]) continue;
      out = `${out.slice(0, start)}${JSON.stringify(values[i])}${out.slice(end)}`;
    }
    return out;
  }
  const head = values.slice(0, values.length - keep).map((value) => JSON.stringify(value));
  const keptFrom = spans[spans.length - keep]![0];
  const replacement = head.length > 0 ? `${head.join(', ')}, ` : '';
  return `${text.slice(0, target.valueStart + 1)}${replacement}${text.slice(keptFrom)}`;
}

/**
 * Removes every element equal to `value` from an existing string array, leaving the rest of the
 * file alone: only the element and one comma go, so comments between elements stay in place.
 * Null when the path is missing or is not an array of strings.
 */
export function withoutStringArrayValue(text: string, keys: string[], value: string): string | null {
  let out = text;
  let removed = false;
  for (;;) {
    const target = findPath(out, keys);
    if (!target || out[target.valueStart] !== '[') return removed ? out : null;
    const spans: Array<[number, number]> = [];
    let at = target.valueStart + 1;
    while (at < out.length && out[at] !== ']') {
      if (/\s/.test(out[at]!)) at++;
      else if (out[at] === '/' && (out[at + 1] === '/' || out[at + 1] === '*')) {
        at = skipComment(out, at);
        if (at < 0) return null;
      } else if (out[at] === ',') at++;
      else if (out[at] === '"') {
        const end = skipString(out, at);
        if (end < 0) return null;
        spans.push([at, end]);
        at = end;
      } else return null;
    }
    if (out[at] !== ']') return null;
    let hit: [number, number] | null = null;
    for (const span of spans) {
      try {
        if (JSON.parse(out.slice(span[0], span[1])) === value) {
          hit = span;
          break;
        }
      } catch {
        return null;
      }
    }
    if (!hit) return out;
    const hitAt = spans.indexOf(hit);
    const [start, end] = hit;
    // The separator is found forward from the element (or from the one before it, when the hit is
    // last), skipping comments, so only the element and the comma go and comments stay.
    const separator = (from: number): number => {
      let probe = from;
      for (;;) {
        if (probe < out.length && /\s/.test(out[probe]!)) probe++;
        else if (out[probe] === '/' && (out[probe + 1] === '/' || out[probe + 1] === '*')) {
          probe = skipComment(out, probe);
          if (probe < 0) return -1;
        } else return probe;
      }
    };
    const after = separator(end);
    if (after < 0) return null;
    if (out[after] === ',') out = `${out.slice(0, start)}${out.slice(end, after)}${out.slice(after + 1)}`;
    else {
      if (hitAt === 0) return null;
      const before = separator(spans[hitAt - 1]![1]);
      if (before < 0 || out[before] !== ',') return null;
      out = `${out.slice(0, before)}${out.slice(before + 1, start)}${out.slice(end)}`;
    }
    removed = true;
  }
}
