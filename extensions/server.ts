// OpenCode plugin entry: maps its plugin API onto the shared ExtensionApi the mode extensions consume.
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from '@opencode/plugin';
import cavemanSessionExtension from './caveman/index.ts';
import pstackSessionExtension from './pstack/index.ts';
import tokenfoldSessionExtension from './tokenfold/index.ts';
import rtkSessionExtension from './rtk/session.ts';
import rtkFilterExtension, {
  FILTER_BY_TOOL,
  filterableText,
  filterThroughRtk,
  MIN_FILTER_BYTES,
  rtkActive,
} from './rtk/filter.ts';
import comboToggleExtension from './combo/index.ts';
import tersioCommandsExtension from './commands/index.ts';
import codegraphSessionExtension from './codegraph/index.ts';
import trim2Extension, {trimToolResult} from './trim2/index.ts';
import {readTrim2Default} from './shared/plugin-settings.ts';
import { onToolFinished } from './codegraph/client.ts';
import { getSharedComboState, reconcileSharedComboEntries } from './shared/session-state.ts';
import { formatStatus } from './shared/status.ts';
import { resolveRtkBinary, shimCommand, withResolvers } from './shared/utils.ts';
import { appendUsage } from './shared/usage-ledger.ts';
import type { ExtensionApi, ExtensionCtx, InputEvent, SessionEntry, SystemPromptEvent } from './shared/types.ts';

// The first hook of an unseen session runs its session_start handlers.
function sidOf(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

interface CommandConfig {
  description: string;
  handler: (args: string, ctx: ExtensionCtx) => Promise<void>;
}

interface ToolConfig {
  name: string;
  description: string;
  parameters: unknown;
  execute: (
    toolCallId: string,
    params: { args: string[]; [key: string]: unknown },
    signal: AbortSignal | undefined,
    onUpdate: ((data: unknown) => void) | undefined,
    ctx: ExtensionCtx | undefined,
  ) => Promise<{ isError: boolean; content: { type: string; text: string }[]; details: Record<string, unknown> }>;
}

// The npm name, so the plugin list reads the same as the OMP and pi installs.
const plugin: Plugin.Plugin = {
  id: '@krtclcdy/tersio',
  async setup(ctx) {
    // Entries are scoped per session; an unseen ID restores on its first hook.
    const sessions = new Map<string, SessionEntry[]>();
    const started = new Map<string, Promise<void>>();
    // Trim-2's query is the last user ask; the stub session holds no messages, so the prompt hook keeps it.
    const lastPrompts = new Map<string, string>();
    let activeSid: string | undefined;
    const loadEntries = async (sid: string): Promise<SessionEntry[]> => {
      const own = ((await ctx.storage.get(`entries:${sid}`)) as SessionEntry[] | undefined) ?? [];
      if (own.length) return own;
      // Pre-scoped installs kept one global list; adopt it once and clear it so it cannot shadow saved defaults later.
      const legacy = ((await ctx.storage.get('entries')) as SessionEntry[] | undefined) ?? [];
      if (legacy.length) void ctx.storage.set('entries', []).catch(() => {});
      return [...legacy];
    };
    const sessionEntriesOf = (sid: string): SessionEntry[] => {
      let list = sessions.get(sid);
      if (!list) {
        list = [];
        sessions.set(sid, list);
      }
      return list;
    };
    const persist = (sid: string): void => {
      // SAFETY: the storage API is generic over its payload; the value round-trips unchanged.
      void ctx.storage.set(`entries:${sid}`, sessionEntriesOf(sid) as unknown as never).catch(() => {});
    };
    const stubCtx = (sid?: string): ExtensionCtx => ({
      hasUI: false,
      cwd: ctx.location.directory,
      sessionManager:
        sid === undefined
          ? { getBranch: () => [], getEntries: () => [] }
          : {
              getBranch: () => sessionEntriesOf(sid),
              getEntries: () => sessionEntriesOf(sid),
            },
    });
    // Modes live in process-wide state, so load this session's own right before each synchronous read.
    // Only the synchronous part of `work` is scoped: another session may run at its first await.
    const inSession = <T>(sid: string | undefined, work: () => T): T => {
      const previous = activeSid;
      activeSid = sid;
      if (sid !== undefined) reconcileSharedComboEntries(sessionEntriesOf(sid));
      try {
        return work();
      } finally {
        activeSid = previous;
      }
    };
    // Starts are chained so appends land in the calling session.
    let startQueue = Promise.resolve();
    const runSessionStart = (sid: string): void => {
      const prev = started.get(sid);
      if (prev) return;
      const run = startQueue
        .then(async () => {
          for (const row of await loadEntries(sid)) sessionEntriesOf(sid).push(row);
          try {
            for (const handler of lifecycle.get('session_start') ?? [])
              await inSession(sid, () => handler({}, stubCtx(sid)));
          } finally {
            persist(sid);
          }
        })
        .catch(() => {});
      started.set(sid, run);
      startQueue = run;
    };
    const ensureSession = (sid: string): Promise<void> => {
      runSessionStart(sid);
      return started.get(sid) ?? Promise.resolve();
    };
    const commands = new Map<string, CommandConfig>();
    const tools = new Map<string, ToolConfig>();
    const beforeStart: Array<(event: SystemPromptEvent, ctx: ExtensionCtx) => unknown> = [];
    const inputHandlers: Array<(event: InputEvent) => unknown> = [];
    const lifecycle = new Map<string, Array<(event: unknown, ctx: ExtensionCtx) => unknown>>();

    const host: ExtensionApi = {
      hostId: 'opencode',
      setLabel() {},
      registerCommand(name, config) {
        commands.set(name, config);
      },
      registerTool(tool) {
        tools.set(tool.name, tool as ToolConfig);
      },
      appendEntry(type, data) {
        if (activeSid === undefined) return;
        sessionEntriesOf(activeSid).push({ type: 'custom', customType: type, data });
        persist(activeSid);
      },
      exec: (cmd, args, opts) =>
        new Promise((resolve) => {
          execFile(cmd, args, { signal: opts?.signal, cwd: opts?.cwd }, (error, stdout, stderr) => {
            const raw = (error as { code?: unknown } | null)?.code;
            // A non-numeric code is a spawn failure (ENOENT, EACCES, abort, maxBuffer) and must not read as success.
            const code = typeof raw === 'number' ? raw : error ? 1 : 0;
            resolve({
              stdout: stdout ?? '',
              stderr: stderr ?? '',
              code,
              killed: !!(error as { killed?: boolean } | null)?.killed,
            });
          });
        }),
      cwd: ctx.location.directory,
      on: (event, handler) => {
        if (event === 'before_agent_start') {
          beforeStart.push(handler as (event: SystemPromptEvent, ctx: ExtensionCtx) => unknown);
          return;
        }
        if (event === 'input') {
          inputHandlers.push(handler as (event: InputEvent) => unknown);
          return;
        }
        const list = lifecycle.get(event) ?? [];
        list.push(handler as (event: unknown, ctx: ExtensionCtx) => unknown);
        lifecycle.set(event, list);
      },
    };

    for (const extension of [
      cavemanSessionExtension,
      pstackSessionExtension,
      tokenfoldSessionExtension,
      rtkSessionExtension,
      rtkFilterExtension,
      comboToggleExtension,
      tersioCommandsExtension,
      codegraphSessionExtension,
      trim2Extension,
    ])
      extension(host);
    await ctx.command.transform((editor) => {
      for (const [name, config] of commands) {
        editor.add({
          name,
          description: config.description,
          execute: async (input) => {
            const sid = sidOf((input as { sessionID?: unknown }).sessionID);
            if (sid) await ensureSession(sid);
            const text = typeof input.prompt?.text === 'string' ? input.prompt.text : '';
            const args = text.includes(' ') ? text.slice(text.indexOf(' ') + 1).trim() : '';
            // Shared handlers notify via ui.notify, which OpenCode lacks; echo it back so a command does not answer blank.
            const notes: string[] = [];
            const cmdCtx: ExtensionCtx = {
              ...stubCtx(sid),
              hasUI: true,
              ui: {
                notify: (message: string) => {
                  notes.push(message);
                },
              },
            };
            let state = getSharedComboState();
            await inSession(sid, () => {
              const run = config.handler(args, cmdCtx);
              state = getSharedComboState();
              return run;
            });
            const reply = notes.length ? notes.join('\n') : formatStatus(state);
            await ctx.session.prompt({ sessionID: input.sessionID, text: reply });
          },
        });
      }
    });

    await ctx.tool.transform((editor) => {
      for (const tool of tools.values()) {
        editor.add({
          name: tool.name,
          description: tool.description,
          input: tool.parameters as { type: 'object'; properties: Record<string, unknown>; required?: string[] },
          execute: async (input, context) => {
            const params = input !== null && typeof input === 'object' ? (input as Record<string, unknown>) : {};
            const args = Array.isArray(params.args) ? (params.args as string[]) : [];
            const sid = sidOf(
              context && typeof context === 'object' && 'sessionID' in context ? context.sessionID : undefined,
            );
            if (sid) await ensureSession(sid);
            const result = await inSession(sid, () =>
              tool.execute('t', { ...params, args }, undefined, undefined, stubCtx(sid)),
            );
            return { content: result.content.map((part) => part.text).join('\n') };
          },
        });
      }
    });

    // The tree ships the ruleset beside the extensions, and OpenCode reads no node_modules from a plugin dir.
    try {
      await ctx.skill.transform((editor) => {
        for (const skill of bundledSkills()) editor.add(skill as never);
      });
    } catch {
      // Hosts without the skill transform keep the ruleset in the prompt alone.
    }

    await ctx.session.hook('context', async (event) => {
      const sid = sidOf((event as { sessionID?: unknown }).sessionID);
      if (sid) await ensureSession(sid);
      const systemParts = event.system.map((part) => (part.type === 'text' ? part.text : '')).filter(Boolean);
      for (const handler of beforeStart) {
        const result = await inSession(sid, () =>
          handler({ systemPrompt: [...systemParts] } as SystemPromptEvent, stubCtx(sid)),
        );
        if (!result || typeof result !== 'object' || !('systemPrompt' in result)) continue;
        const parts =
          typeof (result as { systemPrompt: unknown }).systemPrompt === 'string'
            ? [(result as { systemPrompt: string }).systemPrompt]
            : Array.isArray((result as { systemPrompt: unknown }).systemPrompt)
              ? (result as { systemPrompt: string[] }).systemPrompt
              : [];
        for (const part of parts) {
          if (!systemParts.includes(part)) event.system.push({ type: 'text', text: part });
        }
      }
    });

    await ctx.session.hook('prompt', async (event) => {
      const sid = sidOf((event as { sessionID?: unknown }).sessionID);
      if (sid) await ensureSession(sid);
      if (typeof event.prompt?.text === 'string' && event.prompt.text) lastPrompts.set(sid ?? '', event.prompt.text);
      for (const handler of inputHandlers)
        await inSession(sid, () => handler({ text: event.prompt.text, source: 'interactive' }));
    });

    // rtk has its own OpenCode plugin; doing this here keeps one entry in the plugin list.
    await ctx.tool.hook('execute.before', async (event) => {
      const tool = String(event.tool ?? '').toLowerCase();
      if (tool !== 'bash' && tool !== 'shell') return;
      const input = event.input as { command?: unknown } | null | undefined;
      if (typeof input?.command !== 'string' || !input.command) return;
      // /rtk off must stop the rewrite too, or the mode switch only silences the prompt block.
      const sid = sidOf('sessionID' in event ? event.sessionID : undefined);
      if (sid) await ensureSession(sid);
      // No await may sit between this gate and the rewrite: the mode listener also sets RTK_DISABLED for rtk.
      const rtkOn = sid
        ? inSession(sid, () => getSharedComboState().rtk === 'on')
        : rtkActive(undefined, 'opencode');
      if (!rtkOn) return;
      // The session's directory is where OpenCode's own rules live, so the hook judges the rewrite there.
      const cwd = existsSync(ctx.location.directory) ? ctx.location.directory : undefined;
      const rewritten = await rewriteCommand(input.command, cwd);
      if (!rewritten || rewritten === input.command) return;
      const original = input.command;
      input.command = rewritten;
      // The transcript stores the pre-hook command, so the rewrite leaves its own row.
      appendUsage('rtk-audit', `opencode ${original}`);
    });

    // Built-in grep and glob output never reaches the bash hook; mutate result.content in place.
    try {
      await ctx.tool.hook('execute.after', async (event) => {
        const hook = event as { tool?: unknown; status?: unknown; sessionID?: unknown; result?: { content?: unknown } };
        if (hook.status !== 'completed') return;
        const toolName = String(hook.tool ?? '').toLowerCase();
        const sid = sidOf(hook.sessionID);
        if (sid) await ensureSession(sid);
        // A completed call did not fail, so the codegraph gating only has to read the tool name and settings.
        onToolFinished(toolName, false, ctx.location.directory, 'opencode');
        const filter = FILTER_BY_TOOL.get(toolName);
        if (!filter || !hook.result) return;
        const text = filterableText(hook.result.content);
        if (text === null || text.length < MIN_FILTER_BYTES) return;
        // Read the mode from the payload's own session, not the last one to run a start hook.
        const rtkOn = sid
          ? inSession(sid, () => getSharedComboState().rtk === 'on')
          : rtkActive(undefined, 'opencode');
        if (!rtkOn) return;
        const bin = resolveRtkBinary();
        if (!bin) return;
        const filtered = await filterThroughRtk(execRtk, { bin, filter, text });
        if (filtered) hook.result.content = [{ type: 'text', text: filtered }];
      });
    } catch {
      // Hosts without the after-hook keep the unfiltered result.
    }

    // Trim-2 trims whatever survives the filter above; the tool itself is registered by trim2Extension.
    try {
      await ctx.tool.hook('execute.after', async (event) => {
        const hook = event as { tool?: unknown; status?: unknown; sessionID?: unknown; result?: { content?: unknown } };
        if (hook.status !== 'completed' || !hook.result) return;
        const toolName = String(hook.tool ?? '').toLowerCase();
        if (toolName === 'trim2_retrieve') return;
        if (!(process.env.TERSIO_TRIM2 === '1' || readTrim2Default('opencode'))) return;
        const text = filterableText(hook.result.content);
        if (text === null) return;
        const sid = sidOf(hook.sessionID);
        const trimmed = await trimToolResult('opencode', text, lastPrompts.get(sid ?? '') ?? '', null, toolName, []);
        if (trimmed !== null) hook.result.content = [{ type: 'text', text: trimmed }];
      });
    } catch {
      // Hosts without the after-hook keep the untrimmed result.
    }
  },
};

/** execFile with the promise shape `filterThroughRtk` expects. */
function execRtk(
  cmd: string,
  args: string[],
  opts?: { signal?: AbortSignal; timeout?: number },
): Promise<{ stdout: string; code: number }> {
  const { promise, resolve } = withResolvers<{ stdout: string; code: number }>();
  // cmd.exe parses its own quoting, so the command string must reach it verbatim: Node's default escaping turns the inner quotes into `\"` and the redirect then fails.
  const shim = shimCommand(cmd, args);
  execFile(
    shim.cmd,
    shim.args,
    { signal: opts?.signal, timeout: opts?.timeout, windowsVerbatimArguments: process.platform === 'win32' },
    (error, stdout) => {
      const out = stdout ?? '';
      if (!error) {
        resolve({ stdout: out, code: 0 });
        return;
      }
      // A non-numeric code is a spawn failure (ENOENT, EACCES, killed) and must not read as success.
      const raw = (error as { code?: unknown }).code;
      resolve({ stdout: out, code: typeof raw === 'number' ? raw : 1 });
    },
  );
  return promise;
}

/** The bundled ruleset's skill dirs, beside the plugin entry: OpenCode reads no node_modules from a plugin. */
const PONYTAIL_BUNDLE_SKILLS = join(dirname(fileURLToPath(import.meta.url)), 'ponytail-bundle', 'skills');

/** Frontmatter a SKILL.md carries: flat keys only, the shape every bundled skill uses. */
function parseSkillFile(
  file: string,
): { id: string; name: string; description: string; path: string; content: string } | null {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---[^\S\n]*\r?\n?([\s\S]*)$/);
  if (!match) return null;
  const field = (key: string): string | undefined => {
    const lines = match[1].split(/\r?\n/);
    const at = lines.findIndex((line) => line.startsWith(`${key}:`));
    if (at === -1) return undefined;
    const value = lines[at].slice(key.length + 1).trim();
    if (value[0] !== '>' && value[0] !== '|') return value;
    // Folded (`>`) joins the indented lines; the next unindented key ends the block.
    const block: string[] = [];
    for (const line of lines.slice(at + 1)) {
      if (line.trim() !== '' && !/^\s/.test(line)) break;
      block.push(line.trim());
    }
    while (block.length > 0 && block[block.length - 1] === '') block.pop();
    return block.join(value[0] === '|' ? '\n' : ' ');
  };
  const id = field('name') ?? basename(dirname(file));
  return { id, name: id, description: field('description') ?? '', path: file, content: match[2] };
}

/** Every bundled skill, or an empty list when the installer has not bundled them. */
function bundledSkills(): ReturnType<typeof parseSkillFile>[] {
  let entries;
  try {
    entries = readdirSync(PONYTAIL_BUNDLE_SKILLS, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: ReturnType<typeof parseSkillFile>[] = [];
  for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const skill = parseSkillFile(join(PONYTAIL_BUNDLE_SKILLS, entry.name, 'SKILL.md'));
    if (skill) out.push(skill);
  }
  return out;
}

function rewriteCommand(command: string, cwd?: string): Promise<string | null> {
  const bin = resolveRtkBinary();
  if (!bin) return Promise.resolve(null);
  const { promise, resolve } = withResolvers<string | null>();
  // A `.cmd` shim cannot be spawned directly on Windows, so it runs through the shell.
  const shim = shimCommand(bin, ['hook', 'opencode', command]);
  execFile(shim.cmd, shim.args, { timeout: 5000, cwd }, (error, stdout) => {
    // A kill or timeout means untrustworthy output; pass the command through.
    const err = error as { killed?: boolean; signal?: unknown } | null;
    if (err && (err.killed || err.signal)) {
      resolve(null);
      return;
    }
    try {
      const parsed = JSON.parse(String(stdout)) as { command?: unknown };
      const rewritten = parsed.command;
      resolve(typeof rewritten === 'string' && rewritten !== command ? rewritten : null);
      return;
    } catch {
      // An rtk without the OpenCode hook answers nothing; the plain rewrite still stands.
    }
    plainRewrite(bin, command, cwd).then(resolve, () => resolve(null));
  });
  return promise;
}

/** The plain rewrite, for an rtk that predates the OpenCode hook. The exit code is the contract. */
function plainRewrite(bin: string, command: string, cwd?: string): Promise<string | null> {
  const { promise, resolve } = withResolvers<string | null>();
  const shim = shimCommand(bin, ['rewrite', command]);
  execFile(shim.cmd, shim.args, { timeout: 5000, cwd }, (error, stdout) => {
    const err = error as { killed?: boolean; signal?: unknown; code?: unknown } | null;
    if (err && (err.killed || err.signal)) {
      resolve(null);
      return;
    }
    const code = typeof err?.code === 'number' ? err.code : 0;
    // Exit 1 is the only "no equivalent" answer, so anything else with output rewrites.
    if (code === 1) {
      resolve(null);
      return;
    }
    const out = String(stdout).trim();
    resolve(out && out !== command && (code === 0 || code === 3) ? out : null);
  });
  return promise;
}

export default plugin;
