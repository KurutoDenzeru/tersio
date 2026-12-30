import { beforeEach, expect, test, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply, inject, name } from '../../extensions/dsh/index.ts';
import { cachePut } from '../../extensions/shared/cache-store.ts';
import { readTrim2Stats } from '../../extensions/shared/usage-ledger.ts';
import { sha256Hex } from '../../extensions/shared/utils.ts';

// A sidecar stub keeps the post-execute wiring test off the network and the real binary.
const sidecar = vi.hoisted(() => ({
  trims: [] as Array<{ text: string; query: string }>,
  retrievals: [] as string[],
}));
vi.mock('../../extensions/shared/trim2-sidecar.ts', () => ({
  trimToolOutput: async (text: string, query: string) => {
    sidecar.trims.push({ text, query });
    return { text: 'stub trimmed ERROR line', handle: 'stub-handle' };
  },
  retrieveTrimmed: async (handle: string) => {
    sidecar.retrievals.push(handle);
    return handle === 'stub-handle' ? 'upstream original text' : null;
  },
}));
beforeEach(() => {
  sidecar.trims.length = 0;
  sidecar.retrievals.length = 0;
  delete process.env.TERSIO_TRIM2;
});

// The DSH entry as the loader sees it: a module it imports, then applies against its context.
function tersioHome(): string {
  return process.env.TERSIO_HOME as string;
}

async function withStore(from: string, body: () => Promise<void>): Promise<void> {
  const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-dsh-rtk-run-'));
  const previous = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    TERSIO_HOME: process.env.TERSIO_HOME,
  };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.TERSIO_HOME = path.join(home, '.tersio');
  mkdirSync(tersioHome(), { recursive: true });
  writeFileSync(path.join(tersioHome(), 'settings.json'), from, 'utf8');
  try {
    await body();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  }
}

type CapturedTool = {
  name: string;
  parameters?: Record<string, unknown>;
  output: { schema: { type?: string } };
  execute: (args: unknown, exec?: unknown) => Promise<unknown>;
};

type CapturedCommand = {
  name: string;
  handler: (context: { rawInput: string }) => Promise<{ kind: string; text: string }>;
};

/** Registers the plugin against a stand-in context and hands back what it published. */
function captureCtx(directory?: string): {
  tools: CapturedTool[];
  sections: Array<{ name: string; text: () => string }>;
  commands: CapturedCommand[];
  handlers: Map<string, (...args: unknown[]) => unknown>;
} {
  const tools: CapturedTool[] = [];
  const sections: Array<{ name: string; text: () => string }> = [];
  const commands: CapturedCommand[] = [];
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const ctx: Record<string, unknown> = {
    tools: {
      register: (tool: CapturedTool) => {
        tools.push(tool);
        return () => {};
      },
    },
    systemPrompt: {
      section: (section: { name: string; text: string | (() => string) }) => {
        sections.push({
          name: section.name,
          text: () => (typeof section.text === 'function' ? section.text() : section.text),
        });
        return () => {};
      },
    },
    commands: {
      register: (command: CapturedCommand) => {
        commands.push(command);
        return () => {};
      },
    },
    on: (event: string, listener: (...args: unknown[]) => unknown) => {
      handlers.set(event, listener);
      return () => {};
    },
  };
  if (directory)
    ctx.inject = (deps: string[], callback: (scoped: unknown) => void) => {
      if (deps[0] === 'workingDirectory') callback({ ...ctx, workingDirectory: { ensure: async () => directory } });
    };
  apply(ctx as unknown as Parameters<typeof apply>[0]);
  return { tools, sections, commands, handlers };
}

// #93: DSH checks execute()\u2019s value against output.schema and threw "value" must be a string on every call.
test('rtk_run answers the string its own schema declares', async () => {
  await withStore(JSON.stringify({ rtkDefault: false }), async () => {
    const { tools } = captureCtx();
    const tool = tools.find((t) => t.name === 'rtk_run');
    expect(tool, 'the plugin must register rtk_run').toBeDefined();
    expect(tool?.output.schema.type).toBe('string');
    // rtk off runs the command plainly, which is one of the two return sites that broke.
    const value = await tool?.execute({ command: 'echo hello', workdir: process.cwd() });
    expect(typeof value, 'rtk_run returned ' + JSON.stringify(value) + ' and the schema says string').toBe('string');
    expect(value).toBe('hello');
  });
});

test('rtk_run keeps returning a string when the command fails', async () => {
  await withStore(JSON.stringify({ rtkDefault: false }), async () => {
    const { tools } = captureCtx();
    const value = await tools
      .find((t) => t.name === 'rtk_run')
      ?.execute({ command: 'exit 3', workdir: process.cwd() });
    // The failing branch built { content } too, so it failed the same schema check.
    expect(typeof value).toBe('string');
    expect(value).not.toBe('');
  });
});

test('rtk_run runs in the session directory', async () => {
  await withStore(JSON.stringify({ rtkDefault: false }), async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'tersio-dsh-cwd-'));
    try {
      const { tools } = captureCtx(directory);
      const value = await tools
        .find((t) => t.name === 'rtk_run')
        ?.execute({ command: `"${process.execPath}" -p "process.cwd()"` }, { agent: {} });
      expect(realpathSync(String(value))).toBe(realpathSync(directory));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
test('rtk_run refuses to guess a directory', async () => {
  await withStore(JSON.stringify({ rtkDefault: false }), async () => {
    const { tools } = captureCtx();
    const tool = tools.find((t) => t.name === 'rtk_run');
    await expect(tool?.execute({ command: 'echo hello' }, { agent: {} })).rejects.toThrow(/absolute path/);
  });
});
test('a DSH switch refuses a malformed settings file and leaves it untouched', async () => {
  const broken = '{"rtkDefault": true,}';
  await withStore(broken, async () => {
    const { commands } = captureCtx();
    const reply = await commands.find((c) => c.name === 'rtk')?.handler({ rawInput: 'on' });
    expect(reply?.kind).toBe('error');
    expect(readFileSync(path.join(tersioHome(), 'settings.json'), 'utf8')).toBe(broken);
  });
});
test('a DSH switch keeps other hosts and shared keys', async () => {
  await withStore(JSON.stringify({ retentionDays: 30, hosts: { pi: { rtkDefault: false } } }), async () => {
    const { commands } = captureCtx();
    await commands.find((c) => c.name === 'rtk')?.handler({ rawInput: 'on' });
    expect(JSON.parse(readFileSync(path.join(tersioHome(), 'settings.json'), 'utf8'))).toMatchObject({
      retentionDays: 30,
      hosts: { pi: { rtkDefault: false }, dsh: { rtkDefault: true } },
    });
  });
});
// #91: the published entry is dist/extensions/dsh/index.js, so the .md rules sit three levels up from it.
test('the mode rule bodies load from the published entry, not only from a checkout', async () => {
  const store = { cavemanDefault: 'ultra', ponytailDefault: 'ultra', pstackDefault: 'on' };
  await withStore(JSON.stringify(store), async () => {
    const { sections } = captureCtx();
    const text = sections.find((s) => s.name === 'tersio-modes')?.text() ?? '';
    expect(text.length).toBeGreaterThan(1000);
    // Each body has its own fallback sentence, and every one of them names the file it could not read.
    expect(text).not.toContain('is missing. Run: tersio doctor');
    expect(text).toContain('pstack mode active for this session');
  });
});

test('the dsh export targets the compiled entry, so Node never strips types under node_modules', () => {
  const pkg = JSON.parse(readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as {
    exports?: Record<string, string>;
    files?: string[];
  };
  // Node refuses type stripping for any file resolved under node_modules, so a .ts target cannot load from npm.
  for (const key of ['.', './dsh-plugin']) {
    expect(pkg.exports?.[key], 'exports[' + key + '] must target compiled JS').toBe('./dist/extensions/dsh/index.js');
  }
  // The compiled entry only exists after a build, so its TypeScript source has to ship for a fresh checkout.
  expect(pkg.files).toContain('extensions/**/*.ts');
  expect(name).toBe('tersio-dsh');
  expect(inject).toEqual(['tools', 'systemPrompt', 'commands']);
});

const dshAsk = (text: string) => ({
  type: 'user/message',
  data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
});

test('DSH Trim-2 trims through post-execute with the last user ask and records dsh stats', async () => {
  await withStore(JSON.stringify({ hosts: { dsh: { trim2Default: true } } }), async () => {
    const { handlers } = captureCtx();
    const sessionEvent = handlers.get('session/event');
    const postExecute = handlers.get('tools/post-execute');
    expect(sessionEvent, 'session/event listener').toBeDefined();
    expect(postExecute, 'tools/post-execute listener').toBeDefined();
    const text = 'log line: request served\n'.repeat(300);
    const before = readTrim2Stats();
    if (!before) throw new Error('Trim-2 metrics unavailable');
    sessionEvent?.({ id: 'session-1' }, dshAsk('Why did the payment fail?'));
    let nextCalled = false;
    const decision = await postExecute?.(
      { name: 'bash', agent: { id: 'session-1' } },
      { isError: false, content: [{ type: 'text', text }] },
      async () => {
        nextCalled = true;
        return { kind: 'accept' };
      },
    );
    expect(nextCalled).toBe(true);
    const content = (decision as { kind?: unknown; content?: Array<{ type: string; text: string }> }).content;
    expect((decision as { kind?: unknown }).kind).toBe('accept');
    expect(content?.[0].text).toContain('stub trimmed ERROR line');
    expect(content?.[0].text).toContain('[trim-2 elided');
    const hash = sha256Hex(text);
    expect(content?.[0].text).toContain(`recover with trim2_retrieve using t2_${hash.slice(0, 8)}]`);
    expect(sidecar.trims).toEqual([{ text, query: 'Why did the payment fail?' }]);
    const after = readTrim2Stats();
    if (!after) throw new Error('Trim-2 metrics unavailable');
    expect(after.dsh.calls - before.dsh.calls).toBe(1);
    expect(after.dsh.bytesSaved - before.dsh.bytesSaved).toBeGreaterThan(0);
  });
});

test('DSH trim2_retrieve recovers cached originals and refuses bad input', async () => {
  await withStore('{}', async () => {
    const { tools } = captureCtx();
    const tool = tools.find((t) => t.name === 'trim2_retrieve');
    expect(tool, 'trim2_retrieve must be registered on every DSH session').toBeDefined();
    const text = 'line one\nERROR ledger timeout\nline three';
    const hash = sha256Hex(text);
    const id = `t2_${hash.slice(0, 8)}`;
    expect(cachePut(`trim2.${hash}`, text)).toBe(true);
    expect(cachePut(`trim2.id.${id}`, hash)).toBe(true);
    expect(await tool?.execute({ args: [id] })).toBe(text);
    expect(await tool?.execute({ args: [id, '2', '2'] })).toBe('ERROR ledger timeout');
    expect(await tool?.execute({ args: ['stub-handle'] })).toBe('upstream original text');
    await expect(tool?.execute({ args: [] })).rejects.toThrow(/Invalid arguments/);
    await expect(tool?.execute({ args: ['t2_missing'] })).rejects.toThrow(/No trim-2 original/);
  });
});

test('DSH Trim-2 stays off unless enabled and leaves errors, retrieval and replaced results alone', async () => {
  await withStore('{}', async () => {
    const { handlers } = captureCtx();
    const postExecute = handlers.get('tools/post-execute');
    handlers.get('session/event')?.({ id: 'session-1' }, dshAsk('Why did the payment fail?'));
    const big = 'x\n'.repeat(3000);
    const call = (toolName: string, result: unknown) =>
      postExecute?.({ name: toolName, agent: { id: 'session-1' } }, result, async () => ({ kind: 'accept' }));
    expect(await call('bash', { isError: false, content: [{ type: 'text', text: big }] })).toEqual({ kind: 'accept' });
    expect(sidecar.trims).toHaveLength(0);
    process.env.TERSIO_TRIM2 = '1';
    try {
      expect(await call('bash', { isError: true, content: [{ type: 'text', text: big }] })).toEqual({
        kind: 'accept',
      });
      expect(await call('trim2_retrieve', { isError: false, content: [{ type: 'text', text: big }] })).toEqual({
        kind: 'accept',
      });
      expect(await call('bash', { isError: false, content: [{ type: 'image', data: 'x' }] })).toEqual({
        kind: 'accept',
      });
      const alreadyReplaced = await postExecute?.(
        { name: 'bash', agent: { id: 'session-1' } },
        { isError: false, content: [{ type: 'text', text: big }] },
        async () => ({ kind: 'accept', content: [{ type: 'text', text: 'other hook' }] }),
      );
      expect(alreadyReplaced).toEqual({ kind: 'accept', content: [{ type: 'text', text: 'other hook' }] });
      expect(sidecar.trims).toHaveLength(0);
    } finally {
      delete process.env.TERSIO_TRIM2;
    }
  });
});
