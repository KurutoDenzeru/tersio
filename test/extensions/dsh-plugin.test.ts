import { expect, test } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply, inject, name } from '../../extensions/dsh/index.ts';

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
  output: { schema: { type?: string } };
  execute: (args: { command: string; workdir?: string }, exec?: unknown) => Promise<unknown>;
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
} {
  const tools: CapturedTool[] = [];
  const sections: Array<{ name: string; text: () => string }> = [];
  const commands: CapturedCommand[] = [];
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
    on: () => () => {},
  };
  if (directory)
    ctx.inject = (deps: string[], callback: (scoped: unknown) => void) => {
      if (deps[0] === 'workingDirectory') callback({ ...ctx, workingDirectory: { ensure: async () => directory } });
    };
  apply(ctx as unknown as Parameters<typeof apply>[0]);
  return { tools, sections, commands };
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
