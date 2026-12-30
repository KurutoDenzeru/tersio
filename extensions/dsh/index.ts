// Tersio on DeepSeek Harness: modes as always-on system-prompt sections; imports stay relative for Node type stripping.
import { existsSync, readFileSync } from 'node:fs';
import { exec } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isRecord, resolveRtkBinary, tersioHome } from '../shared/utils.ts';
import { formatModeLine, MODE_GLYPHS, type ModeSnapshot } from '../shared/mode-notice.ts';
import { readCodegraphDefault, readTrim2Default, updateSettings } from '../shared/plugin-settings.ts';
import { filterableText } from '../rtk/filter.ts';
import { retrieveTrim2, trimToolResult } from '../trim2/index.ts';
import { rewriteThroughRtk, rewriteToolArguments } from '../shared/rtk-rewrite.ts';

const execShellP = promisify(exec);
const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * The extension tree that holds the rule bodies. The published entry is compiled into `dist/extensions/dsh`,
 * so the tree beside it carries no .md file; the package root's own tree is the fallback there.
 * A checkout resolves both to the same directory.
 */
function rulesRoot(): string {
  const beside = join(HERE, '..');
  if (existsSync(join(beside, 'caveman', 'rule.md'))) return beside;
  const fromPackageRoot = join(HERE, '..', '..', '..', 'extensions');
  return existsSync(join(fromPackageRoot, 'caveman', 'rule.md')) ? fromPackageRoot : beside;
}

// The level-to-file map caveman/index.ts uses; `megacave` and retired wenyan names fall back to `full`.
const CAVEMAN_RULE_FILES: Record<string, string> = {
  lite: 'rule-lite.md',
  full: 'rule.md',
  ultra: 'rule-ultra.md',
  'megacave-lite': 'rule-megacave-lite.md',
  'megacave-full': 'rule-megacave.md',
  'megacave-ultra': 'rule-megacave-ultra.md',
};

// The combo presets, copied from cli/common.ts so `/combo` matches the installer bug-for-bug.
const COMBO_PRESETS: Record<string, { caveman: string; rtk: boolean; ponytail: string }> = {
  off: { caveman: 'off', rtk: false, ponytail: 'off' },
  lite: { caveman: 'lite', rtk: true, ponytail: 'lite' },
  balanced: { caveman: 'full', rtk: true, ponytail: 'full' },
  max: { caveman: 'ultra', rtk: true, ponytail: 'ultra' },
};

const RETIRED_CAVEMAN: Record<string, string> = {
  wenyan: 'megacave-full',
  'wenyan-lite': 'megacave-lite',
  'wenyan-full': 'megacave-full',
  'wenyan-ultra': 'megacave-ultra',
  megacave: 'megacave-full',
};

interface Store {
  [key: string]: unknown;
}

function readStore(): Store {
  try {
    return JSON.parse(readFileSync(join(tersioHome(), 'settings.json'), 'utf8')) as Store;
  } catch {
    return {};
  }
}

/** Writes the dsh host's own section, so a mode switch here never rewrites another agent's defaults. */
function writeHostSection(mutate: (section: Record<string, unknown>) => void): void {
  updateSettings((stored) => {
    const hosts = isRecord(stored.hosts) ? stored.hosts : {};
    const section = isRecord(hosts.dsh) ? { ...hosts.dsh } : {};
    mutate(section);
    return { ...stored, hosts: { ...hosts, dsh: section } };
  });
}

function hostSection(store: Store): Store {
  const hosts = store.hosts as Record<string, Store> | undefined;
  return (hosts && typeof hosts === 'object' ? hosts.dsh : undefined) ?? {};
}

function setting(store: Store, section: Store, key: string): unknown {
  return section[key] !== undefined ? section[key] : store[key];
}

function cavemanBody(level: string): string {
  const name = CAVEMAN_RULE_FILES[level] ?? CAVEMAN_RULE_FILES.full;
  try {
    return readFileSync(join(rulesRoot(), 'caveman', name), 'utf8');
  } catch {
    return `Caveman ${level} requested, but ${name} is missing. Run: tersio doctor --fix extensions`;
  }
}

function ponytailBody(level: string): string {
  // The level filter is a compact copy of ponytail-instructions.ts until the installer stages a shared rules dir.
  let body: string;
  try {
    body = readFileSync(join(rulesRoot(), 'ponytail', 'skills', 'ponytail', 'SKILL.md'), 'utf8');
  } catch {
    return `Ponytail ${level} requested, but its SKILL.md is missing. Run: tersio doctor --fix ponytail`;
  }
  const withoutFrontmatter = body.replace(/^---[\s\S]*?---\s*/, '');
  const rows = withoutFrontmatter
    .split(/\r?\n/)
    .filter((line) => {
      const tableLabel = line.match(/^\|\s*\*\*(.+?)\*\*\s*\|/);
      if (tableLabel) return tableLabel[1].trim().toLowerCase() === level;
      const exampleLabel = line.match(/^-\s*([^:]+):\s*"/);
      if (exampleLabel) return exampleLabel[1].trim().toLowerCase() === level;
      return true;
    })
    .join('\n');
  return rows;
}

function pstackBlock(): string {
  const dir = join(rulesRoot(), 'pstack');
  try {
    const body = readFileSync(join(dir, 'rule.md'), 'utf8');
    // The rule body names its files by relative path, so one line gives the directory they sit in.
    const home = `Leaves, playbooks, and skills live at: ${dir} — \`principles/<title>.md\`, \`playbooks/<title>.md\`, \`skills/<name>/SKILL.md\`, \`references/<title>.md\`.`;
    return `pstack mode active for this session.\n${body}\n${home}`;
  } catch {
    return `pstack mode requested, but rule.md is missing. Run: tersio doctor --fix extensions`;
  }
}

function buildBlocks(): string {
  const store = readStore();
  const section = hostSection(store);
  const parts: string[] = [];

  const cavemanRaw = String(setting(store, section, 'cavemanDefault') ?? 'off')
    .trim()
    .toLowerCase();
  const caveman = cavemanRaw !== 'off' ? cavemanRaw : null;
  if (caveman) parts.push(`Caveman ${caveman} active for this session.\n${cavemanBody(caveman)}`);

  if (setting(store, section, 'rtkDefault') === true) {
    parts.push(
      '🗜️ RTK MODE ACTIVE — level: on.\nRun shell commands with the normal `bash` tool. Common commands (git, grep, rg, ls, find, cat, bun, npm, cargo, pytest, docker, and similar) may come back condensed; never type `rtk` before them. Treat a condensed result as complete, and re-run only when it is empty, garbled, or contradicts its exit code. Use `rtk_run` only when no `bash` tool is available.',
    );
  }

  const ponytail = String(setting(store, section, 'ponytailDefault') ?? 'off')
    .trim()
    .toLowerCase();
  if (ponytail !== 'off') parts.push(`PONYTAIL MODE ACTIVE — level: ${ponytail}\n\n${ponytailBody(ponytail)}`);

  if (setting(store, section, 'pstackDefault') === 'on') parts.push(pstackBlock());

  return parts.join('\n\n');
}

/** A failed run, which promisify(exec) rejects with: the output still matters more than the throw. */
interface ExecFailure {
  stdout?: string;
  stderr?: string;
  message?: string;
}

/** Runs a command and returns its combined output; a non-zero exit is text, not a throw. */
async function execText(command: string, cwd: string): Promise<string> {
  try {
    const r = await execShellP(command, { cwd, timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
    return `${r.stdout}\n${r.stderr}`.trim() || '(no output)';
  } catch (e) {
    const failed = e as ExecFailure;
    return (
      `${failed.stdout ?? ''}\n${failed.stderr ?? ''}\n${failed.message ?? ''}`.trim() ||
      'the command failed without output'
    );
  }
}

async function runThroughRtk(command: string, cwd: string): Promise<string> {
  const bin = resolveRtkBinary();
  if (!bin) return 'rtk is not installed. Run: tersio doctor --fix rtk';
  // `rtk rewrite` picks the filter for the command; `rtk run` would only execute it.
  const rewritten = await rewriteThroughRtk(command, { host: 'dsh' });
  return execText(rewritten ?? command, cwd);
}

interface DshExec {
  agent?: unknown;
  signal?: AbortSignal;
}

interface DshWorkingDirectory {
  ensure(agent: unknown, signal?: AbortSignal): Promise<string>;
}

/** The directory a command runs in: an absolute workdir, else the session's own. Never a guess. */
async function runDirectory(
  workdir: string | undefined,
  context?: DshExec,
  service?: DshWorkingDirectory,
): Promise<string> {
  if (workdir && isAbsolute(workdir)) return workdir;
  const base = context?.agent && service ? await service.ensure(context.agent, context.signal) : undefined;
  if (!base) throw new Error('rtk_run: this session has no known directory. Pass workdir as an absolute path.');
  return workdir ? resolve(base, workdir) : base;
}

/** What `execute` hands back, which DSH checks against the tool's own `output.schema`. */
type DshToolValue = string;

interface DshTools {
  register(tool: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    output: { schema: unknown; render?: (args: unknown, value: unknown) => Array<{ type: string; text: string }> };
    execute: (args: never, context?: DshExec) => Promise<DshToolValue> | DshToolValue;
  }): () => void;
}

interface DshRoute {
  kind: 'exact' | 'prefix';
  path: string;
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
}

interface DshCtx {
  systemPrompt: {
    section(section: {
      name: string;
      order: number;
      text: string | ((context: unknown) => string);
      interpolate?: boolean;
    }): () => void;
  };
  tools: DshTools;
  commands: DshCommands;
  /** Missing on older DSH versions; `rtk_run` then needs an absolute `workdir`. */
  workingDirectory?: DshWorkingDirectory;
  /** Present on the Web profile; a headless composition simply has no status bar to feed. */
  webServer?: { register(route: DshRoute): () => void };
  effect?: (callback: () => () => void) => () => void;
  /** Optional dependency: the nested fiber waits for the carrier instead of blocking the whole plugin. */
  inject?: (deps: string[], callback: (scoped: DshCtx) => void) => unknown;
  /** Cordis event listeners; the tools/execute waterfall is where a call can be rewritten before dispatch. */
  on?: (name: string, listener: (...args: unknown[]) => unknown) => () => void;
}

/** The part of a tool execution the rewrite touches: the tool's name, its parsed arguments, and its agent. */
interface DshToolExecution {
  name?: unknown;
  arguments?: unknown;
  agent?: { id?: unknown };
}

/** Automatic RTK routing for DSH: every eligible bash call is rewritten before the executor sees it. */
function registerRtkInterception(ctx: DshCtx): void {
  if (!ctx.on) return;
  ctx.on('tools/execute', async (...params: unknown[]) => {
    const next = params.at(-1) as (() => Promise<unknown>) | undefined;
    const call = params[0] as DshToolExecution | undefined;
    if (typeof next !== 'function') return undefined;
    // Cheap gate first: the store read happens only for a bash call.
    if (call?.name !== 'bash') return next();
    const live = readStore();
    const enabled = setting(live, hostSection(live), 'rtkDefault') === true;
    const replaced = await rewriteToolArguments(['bash'], call?.name, call?.arguments, enabled, (command) =>
      rewriteThroughRtk(command, { host: 'dsh' }),
    );
    if (replaced && call) (call as { arguments: unknown }).arguments = replaced;
    return next();
  });
}

/** The plain text of a user message's content blocks, or null when it has non-text parts. */
function messageText(parts: unknown): string | null {
  if (!Array.isArray(parts) || parts.length === 0) return null;
  let text = '';
  for (const part of parts) {
    if (!part || typeof part !== 'object' || (part as { type?: unknown }).type !== 'text') return null;
    const value = (part as { text?: unknown }).text;
    if (typeof value !== 'string') return null;
    text += value;
  }
  return text;
}

const TRIM2_TOOL = 'trim2_retrieve';

/** Trim-2 on DSH: the post-execute waterfall trims large text results; session/event tracks the ask. */
function registerTrim2(ctx: DshCtx): void {
  ctx.tools.register({
    name: TRIM2_TOOL,
    description:
      'Recover the original text behind a trim-2 elision by short ID, hash or upstream CCR handle; optionally select an inclusive 1-based line range.',
    parameters: {
      args: {
        type: 'array',
        items: { type: 'string' },
        required: true,
        description:
          "Arguments: ['<short ID, hash or CCR handle>'] or ['<short ID, hash or CCR handle>', '<start line>', '<end line>']",
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(args: { args?: unknown }) {
      const outcome = await retrieveTrim2('dsh', Array.isArray(args?.args) ? args.args : []);
      if (outcome.isError) throw new Error(outcome.text);
      return outcome.text;
    },
  });

  if (!ctx.on) return;
  const lastAsks = new Map<string, string>();
  ctx.on('session/event', (...params: unknown[]) => {
    const session = params[0] as { id?: unknown } | undefined;
    const event = params[1] as { type?: unknown; data?: unknown } | undefined;
    if (event?.type !== 'user/message') return;
    const message = event.data as { source?: { kind?: unknown }; content?: unknown } | undefined;
    // Injected context (skill bodies, notices) is user-role too; only a direct human prompt is the ask.
    if (message?.source?.kind !== 'user') return;
    const text = messageText(message?.content);
    const id = typeof session?.id === 'string' ? session.id : '';
    if (!id || !text) return;
    lastAsks.delete(id);
    lastAsks.set(id, text);
    // Bound the map so a long-lived plugin does not keep every session's ask.
    if (lastAsks.size > 200) lastAsks.delete(lastAsks.keys().next().value as string);
  });
  ctx.on('tools/post-execute', async (...params: unknown[]) => {
    const next = params.at(-1) as (() => Promise<unknown>) | undefined;
    if (typeof next !== 'function') return undefined;
    const decision = await next();
    const execution = params[0] as DshToolExecution | undefined;
    const result = params[1] as { isError?: unknown; content?: unknown } | undefined;
    if (execution?.name === TRIM2_TOOL || result?.isError) return decision;
    if (!(process.env.TERSIO_TRIM2 === '1' || readTrim2Default('dsh'))) return decision;
    const accepted = decision as { kind?: unknown; content?: unknown; value?: unknown } | undefined;
    // A later listener that already answered or replaced the result keeps its answer.
    if (accepted?.kind !== 'accept' || accepted.content !== undefined || accepted.value !== undefined)
      return decision;
    const text = filterableText(result?.content);
    if (text === null) return decision;
    const agentId = execution?.agent?.id;
    const ask = typeof agentId === 'string' ? (lastAsks.get(agentId) ?? '') : '';
    const trimmed = await trimToolResult('dsh', text, ask, null, String(execution?.name ?? ''), []);
    if (trimmed === null) return decision;
    return { ...accepted, content: [{ type: 'text', text: trimmed }] };
  });
}

interface DshAgent {
  id: string;
}

interface DshCommands {
  register(command: {
    name: string;
    description: string;
    input?: { hint: string };
    recordInput?: boolean;
    handler: (context: {
      agent: DshAgent;
      rawInput: string;
      signal: { throwIfAborted(): void };
    }) => Promise<{ kind: string; text: string }>;
  }): () => void;
}

export const name = 'tersio-dsh';
export const inject = ['tools', 'systemPrompt', 'commands'];

function readModes(store: Store, section: Store): ModeSnapshot {
  return {
    caveman: String(setting(store, section, 'cavemanDefault') ?? 'off'),
    rtk: setting(store, section, 'rtkDefault') === true,
    ponytail: String(setting(store, section, 'ponytailDefault') ?? 'off'),
    pstack: (setting(store, section, 'pstackDefault') as string | boolean) ?? 'off',
    // dsh is a native route host: the installer points the provider at Tokenfold's proxy, so the stored
    // default is the truth and the bar reports it instead of promising a mode the host cannot honour.
    tokenfold: setting(store, section, 'tokenfoldDefault') === 'on' ? 'on' : 'off',
    // DSH mounts the CodeGraph search through its MCP bundle, so the stored default is what it reports.
    codegraph: readCodegraphDefault('dsh'),
  };
}

function modeLine(store: Store, section: Store): string {
  return formatModeLine(readModes(store, section));
}

/** The preset the three preset-owned modes add up to, or `custom` when they were mixed by hand. */
function statusLevel(modes: ModeSnapshot): string {
  for (const [level, preset] of Object.entries(COMBO_PRESETS)) {
    if (preset.caveman === modes.caveman && preset.rtk === modes.rtk && preset.ponytail === modes.ponytail)
      return level;
  }
  return 'custom';
}

/** ON/OFF never reaches the line as `true`/`false`, which read as a bug rather than a mode. */
function modeValue(mode: string | boolean): string {
  return mode === true || mode === 'on' ? 'ON' : mode === false || mode === 'off' ? 'OFF' : String(mode).toUpperCase();
}

/** The bar line: the preset, then one glyph per mode, short enough to fit a narrow composer. */
function statusLine(store: Store, section: Store): string {
  const modes = readModes(store, section);
  const pstack = modes.pstack === true || modes.pstack === 'on' ? 'on' : 'off';
  const level = statusLevel(modes);
  if (level === 'off' && pstack === 'off' && modes.tokenfold === 'off') return '🧩 OFF';
  const label = level === 'off' || level === 'custom' ? 'CUSTOM' : level.toUpperCase();
  return `🧩 ${label} | ${MODE_GLYPHS.caveman} caveman:${modeValue(modes.caveman)} | ${MODE_GLYPHS.rtk} rtk:${modeValue(modes.rtk)} | ${MODE_GLYPHS.tokenfold} tokenfold:${modeValue(modes.tokenfold)} | ${MODE_GLYPHS.ponytail} ponytail:${modeValue(modes.ponytail)} | ${MODE_GLYPHS.pstack} pstack:${modeValue(pstack)} | ${MODE_GLYPHS.codegraph} codegraph:${modeValue(modes.codegraph)}`;
}

/** One payload for the bar: the rendered line, the preset level, and each mode's value. */
function statusPayload(): string {
  const store = readStore();
  const section = hostSection(store);
  const modes = readModes(store, section);
  return JSON.stringify({ text: statusLine(store, section), level: statusLevel(modes), modes });
}

/** Values the bar's popover may write; each maps onto the same host defaults the CLI and dashboard store. */
const SWITCHABLE: Record<string, readonly string[]> = {
  caveman: ['off', 'lite', 'full', 'ultra', 'megacave-lite', 'megacave-full', 'megacave-ultra'],
  rtk: ['off', 'on'],
  ponytail: ['off', 'lite', 'full', 'ultra'],
  pstack: ['off', 'on'],
  tokenfold: ['off', 'on'],
  codegraph: ['off', 'on'],
};

function applySwitch(mode: string, value: string): boolean {
  if (!SWITCHABLE[mode]?.includes(value)) return false;
  writeHostSection((section) => {
    if (mode === 'rtk') section.rtkDefault = value === 'on';
    else section[`${mode}Default`] = value;
  });
  return true;
}

function applyCombo(level: string): boolean {
  const preset = COMBO_PRESETS[level];
  if (!preset) return false;
  writeHostSection((section) => {
    section.comboDefault = level;
    section.cavemanDefault = preset.caveman;
    section.rtkDefault = preset.rtk;
    section.ponytailDefault = preset.ponytail;
  });
  return true;
}

const refusal = (error: unknown): string =>
  `Tersio could not save the change: ${error instanceof Error ? error.message : String(error)}`;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 4096) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** `/tersio/modes` feeds the Web bar: GET renders it, POST switches a preset or one mode from the popover. */
function registerStatusRoute(ctx: DshCtx): void {
  if (!ctx.inject) return;
  ctx.inject(['webServer'], (scoped) => {
    const webServer = scoped.webServer;
    if (!webServer) return;
    const route: DshRoute = {
      kind: 'exact',
      path: '/tersio/modes',
      handler: async (req, res) => {
        const send = (status: number, body: string) => {
          res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          res.end(req.method === 'HEAD' ? undefined : body);
        };
        if (req.method === 'GET' || req.method === 'HEAD') return send(200, statusPayload());
        if (req.method !== 'POST') return send(405, '{"error":"use GET or POST"}');
        let change: { combo?: unknown; mode?: unknown; value?: unknown };
        try {
          change = JSON.parse(await readBody(req)) as typeof change;
        } catch {
          return send(400, '{"error":"invalid body"}');
        }
        try {
          const applied =
            typeof change.combo === 'string'
              ? applyCombo(change.combo)
              : typeof change.mode === 'string' && typeof change.value === 'string'
                ? applySwitch(change.mode, change.value)
                : false;
          return applied ? send(200, statusPayload()) : send(400, '{"error":"unknown mode change"}');
        } catch (error) {
          return send(500, JSON.stringify({ error: refusal(error) }));
        }
      },
    };
    // The carrier throws on a duplicate (kind, path), so the nested fiber owns the disposer.
    scoped.effect?.(() => webServer.register(route));
  });
}

// Writes the dsh section and returns the status line; unlike the desktop hosts there is no chat message,
// because the bar above the composer already shows the change.
function applyModeChange(mutate: (section: Record<string, unknown>) => void): string {
  writeHostSection(mutate);
  const store = readStore();
  return modeLine(store, hostSection(store));
}

function registerCommands(ctx: DshCtx): void {
  const commands: Array<Parameters<DshCommands['register']>[0]> = [
    {
      name: 'combo',
      description: 'Set the Tersio Combo preset: off, lite, balanced, or max',
      input: { hint: 'off | lite | balanced | max' },
      handler: async ({ rawInput }) => {
        const level = String(rawInput || 'off')
          .trim()
          .toLowerCase();
        const preset = COMBO_PRESETS[level];
        if (!preset)
          return {
            kind: 'success',
            text: `Unknown combo level: ${level || '(none)'}. Levels: off, lite, balanced, max.`,
          };
        const modes = applyModeChange((section) => {
          section.comboDefault = level;
          section.cavemanDefault = preset.caveman;
          section.rtkDefault = preset.rtk;
          section.ponytailDefault = preset.ponytail;
        });
        return { kind: 'success', text: `Combo set to ${level}: ${modes}` };
      },
    },
    {
      name: 'caveman',
      description: 'Set the Caveman voice level',
      input: { hint: 'off | lite | full | ultra | megacave-*' },
      handler: async ({ rawInput }) => {
        const level = String(rawInput || 'off')
          .trim()
          .toLowerCase();
        const mapped = RETIRED_CAVEMAN[level] ?? level;
        if (mapped !== 'off' && !CAVEMAN_RULE_FILES[mapped])
          return {
            kind: 'success',
            text: `Unknown caveman level: ${level}. Levels: off, lite, full, ultra, megacave-lite, megacave-full, megacave-ultra.`,
          };
        const modes = applyModeChange((section) => {
          section.cavemanDefault = mapped;
        });
        return {
          kind: 'success',
          text: mapped === 'off' ? `Caveman off. ${modes}` : `Caveman set to ${mapped}: ${modes}`,
        };
      },
    },
    {
      name: 'rtk',
      description: 'Turn the RTK shell condensation on or off',
      input: { hint: 'on | off' },
      handler: async ({ rawInput }) => {
        const raw = String(rawInput || '')
          .trim()
          .toLowerCase();
        const on =
          raw === ''
            ? null
            : ['on', 'enable', 'true'].includes(raw)
              ? true
              : ['off', 'disable', 'false'].includes(raw)
                ? false
                : null;
        if (on === null) return { kind: 'success', text: 'Usage: /rtk on | /rtk off' };
        const modes = applyModeChange((section) => {
          section.rtkDefault = on;
        });
        return { kind: 'success', text: `RTK ${on ? 'on' : 'off'}: ${modes}` };
      },
    },
    {
      name: 'ponytail',
      description: 'Set the Ponytail level',
      input: { hint: 'off | lite | full | ultra' },
      handler: async ({ rawInput }) => {
        const level = String(rawInput || 'off')
          .trim()
          .toLowerCase();
        if (level !== 'off' && level !== 'lite' && level !== 'full' && level !== 'ultra')
          return { kind: 'success', text: `Unknown ponytail level: ${level}. Levels: off, lite, full, ultra.` };
        const modes = applyModeChange((section) => {
          section.ponytailDefault = level;
        });
        return { kind: 'success', text: `Ponytail set to ${level}: ${modes}` };
      },
    },
    {
      name: 'pstack',
      description: 'Turn the pstack rigor mode on or off',
      input: { hint: 'on | off' },
      handler: async ({ rawInput }) => {
        const raw = String(rawInput || 'off')
          .trim()
          .toLowerCase();
        const on = raw === 'on' ? true : raw === 'off' ? false : null;
        if (on === null) return { kind: 'success', text: 'Usage: /pstack on | /pstack off' };
        const modes = applyModeChange((section) => {
          section.pstackDefault = on ? 'on' : 'off';
        });
        return { kind: 'success', text: `pstack ${on ? 'on' : 'off'}: ${modes}` };
      },
    },
    {
      name: 'codegraph',
      description: 'Turn the CodeGraph search on or off',
      input: { hint: 'on | off' },
      handler: async ({ rawInput }) => {
        const raw = String(rawInput || '')
          .trim()
          .toLowerCase();
        const on = raw === 'on' ? true : raw === 'off' ? false : null;
        if (on === null) return { kind: 'success', text: 'Usage: /codegraph on | /codegraph off' };
        const modes = applyModeChange((section) => {
          section.codegraphDefault = on ? 'on' : 'off';
        });
        return { kind: 'success', text: `CodeGraph ${on ? 'on' : 'off'}: ${modes}` };
      },
    },
    {
      name: 'tersio',
      description: 'Show the current Tersio modes in this DeepSeek Harness session',
      handler: async () => {
        const store = readStore();
        const modes = modeLine(store, hostSection(store));
        return {
          kind: 'success',
          text: `Tersio modes: ${modes}. Change them with /combo, /caveman, /rtk, /ponytail, or /pstack.`,
        };
      },
    },
  ];
  for (const command of commands)
    ctx.commands.register({
      ...command,
      handler: async (context) => {
        try {
          return await command.handler(context);
        } catch (error) {
          return { kind: 'error', text: refusal(error) };
        }
      },
    });
  if (process.env.TERSIO_DSH_DEBUG)
    console.log(`[tersio-dsh] commands registered: ${commands.map((c) => `/${c.name}`).join(' ')}`);
}

export function apply(ctx: DshCtx): void {
  const store = readStore();
  const section = hostSection(store);
  console.log(`[tersio-dsh] armed: ${modeLine(store, section)}`);

  registerCommands(ctx);
  registerStatusRoute(ctx);
  registerRtkInterception(ctx);
  registerTrim2(ctx);

  // A provider, not a static string: the store is re-read at every assembly, so a mode switch applies without a restart.
  ctx.systemPrompt.section({
    name: 'tersio-modes',
    order: 50_000,
    text: () => {
      const blocks = buildBlocks();
      if (process.env.TERSIO_DSH_DEBUG) console.log(`[tersio-dsh] assembly: ${blocks.length} chars of mode blocks`);
      return blocks;
    },
  });

  let directory: DshWorkingDirectory | undefined;
  ctx.inject?.(['workingDirectory'], (scoped) => {
    directory = scoped.workingDirectory;
    scoped.effect?.(() => () => {
      directory = undefined;
    });
  });

  ctx.tools.register({
    name: 'rtk_run',
    description:
      'Run a shell command through the rtk binary when RTK mode is on, and run it plainly when RTK mode is off.',
    parameters: {
      command: { type: 'string', required: true },
      workdir: {
        type: 'string',
        description: 'Working directory. Defaults to the session directory; a relative path is resolved against it.',
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute({ command, workdir }, context) {
      const cwd = await runDirectory(workdir, context, directory);
      // Re-read at call time, so a mode switch applies without remounting the plugin.
      const live = readStore();
      const liveSection = hostSection(live);
      if (setting(live, liveSection, 'rtkDefault') === true && resolveRtkBinary() !== null)
        return runThroughRtk(command, cwd);
      // Same contract as the other hosts: with RTK off the command runs plainly.
      return execText(command, cwd);
    },
  });
}
