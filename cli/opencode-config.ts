import {existsSync, promises as fs} from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {findTopLevelKey, spliceTopLevelKey} from '../extensions/shared/jsonc-edit.ts';

/** Edit plugin entries without rewriting other JSONC values or comments. */
function parseConfig(text: string): Record<string, unknown> {
  const stripped = text
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (part) => (part.startsWith('"') ? part : ' '))
    .replace(/"(?:\\.|[^"\\])*"|,\s*(?=[}\]])/g, (part) => (part.startsWith('"') ? part : ''));
  let value: unknown;
  try {
    value = JSON.parse(stripped.trim() || '{}');
  } catch {
    value = null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a config object');
  return value as Record<string, unknown>;
}

/** The edit that registers `pluginDir` and drops the redundant rtk entry. Throws before anything is written. */
export async function planOpencodeEntry(
  configDir: string,
  pluginDir: string,
): Promise<{ file: string; raw: string; next: string }> {
  const json = path.join(configDir, 'opencode.json');
  const jsonc = path.join(configDir, 'opencode.jsonc');
  if (existsSync(json) && existsSync(jsonc))
    throw new Error(`Both OpenCode config files exist; merge them into one, then re-run: ${json}, ${jsonc}`);
  const file = existsSync(jsonc) ? jsonc : json;
  const raw = await fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '{}\n';
    throw error;
  });
  try {
    const next = editOpencodePlugins(
      raw,
      (entry) => typeof entry === 'string' && /[\\/]opencode[\\/]plugins[\\/]rtk\.ts$/.test(entry),
      pluginDir,
    );
    return { file, raw, next };
  } catch (error) {
    throw new Error(`Invalid or uneditable OpenCode config: ${file}: ${(error as Error).message}`, { cause: error });
  }
}

export function editOpencodePlugins(raw: string, remove: (entry: unknown) => boolean, add?: string): string {
  const config = parseConfig(raw);
  if (config.plugins !== undefined && !Array.isArray(config.plugins)) throw new Error('Invalid OpenCode plugins');
  const plugins = (config.plugins ?? []) as unknown[];
  const kept = plugins.filter((entry) => !remove(entry));
  const append = add !== undefined && !kept.includes(add);
  if (append) kept.push(add);
  if (config.plugins === undefined) {
    if (!append) return raw;
    const text = raw.replace(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, '').trim() ? raw : `${raw}\n{}`;
    const next = spliceTopLevelKey(text, 'plugins', kept);
    if (!next || !isDeepStrictEqual(parseConfig(next), { ...config, plugins: kept }))
      throw new Error('Cannot safely edit OpenCode config');
    return next;
  }
  if (kept.length === plugins.length && !append) return raw;
  const found = findTopLevelKey(raw, 'plugins');
  if (!found || raw[found.valueStart] !== '[') throw new Error('Cannot edit OpenCode plugins');
  const tokens = /"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|[^\s]/gy;
  const entries: { start: number; end: number }[] = [];
  const commas: number[] = [];
  let pos = found.valueStart + 1;
  let depth = 0;
  let start = -1;
  let closed = false;
  while (pos < raw.length) {
    if (/\s/.test(raw[pos]!)) {
      pos++;
      continue;
    }
    tokens.lastIndex = pos;
    const token = tokens.exec(raw);
    if (!token) break;
    pos = tokens.lastIndex;
    const value = token[0];
    if (value.startsWith('//') || value.startsWith('/*')) continue;
    if (depth === 0 && value === ']') {
      closed = true;
      break;
    }
    if (depth === 0 && value === ',') {
      commas.push(token.index);
      continue;
    }
    if (start < 0) start = token.index;
    if (value === '{' || value === '[') depth++;
    else if (value === '}' || value === ']') depth--;
    if (depth === 0) {
      entries.push({ start, end: pos });
      start = -1;
    }
  }
  if (!closed || entries.length !== plugins.length) throw new Error('Cannot edit OpenCode plugins');
  const edits: { start: number; end: number; text: string }[] = [];
  const survivors: number[] = [];
  for (let i = 0; i < plugins.length; i++) {
    if (!remove(plugins[i])) survivors.push(i);
    else edits.push({ ...entries[i]!, text: '' });
  }
  for (const comma of commas) {
    const needed = survivors.slice(0, -1).some((i) => comma >= entries[i]!.end && comma < entries[i + 1]!.start);
    if (!needed) edits.push({ start: comma, end: comma + 1, text: '' });
  }
  if (append) {
    const last = survivors.length ? entries[survivors.at(-1)!] : undefined;
    const at = last?.end ?? pos - 1;
    edits.push({ start: at, end: at, text: `${last ? ', ' : ''}${JSON.stringify(add)}` });
  }
  let next = raw;
  for (const edit of edits.toSorted((a, b) => b.start - a.start))
    next = next.slice(0, edit.start) + edit.text + next.slice(edit.end);
  if (!isDeepStrictEqual(parseConfig(next), { ...config, plugins: kept }))
    throw new Error('Cannot safely edit OpenCode config');
  return next;
}
