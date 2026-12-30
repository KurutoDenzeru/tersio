import fs, {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {afterEach, beforeEach, expect, test, vi} from 'vitest';
import {
    enabledTersioMcpEntry,
    ensureTersioMcp,
    removeTersioMcp,
    repointTersioMcp,
    tersioMcpConfigured,
    tersioMcpFile,
    tersioMcpMissingPath,
    tersioMcpStale,
    tersioMcpSupported,
} from '../../extensions/shared/mcp-config.ts';
import {spliceTopLevelKey} from '../../extensions/shared/jsonc-edit.ts';
import {setOmpHostPaths} from '../../extensions/shared/utils.ts';
import {withHome} from '../helpers/env.ts';

beforeEach(() => {
  for (const name of ['OMP_PROFILE', 'PI_PROFILE', 'PI_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'XDG_CONFIG_HOME'])
    vi.stubEnv(name, undefined);
});
afterEach(() => vi.unstubAllEnvs());

test('only an enabled Tersio MCP entry opts into dashboard startup', () => {
  withHome((home) => {
    const file = path.join(home, '.omp', 'agent', 'mcp.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      '{ // comment\n "mcpServers": { "other": { "args": ["--dashboard"] }, "tersio": { "command": "tersio", "args": ["mcp", "--dashboard", "--port", "4567"], }, }, }',
    );
    expect(enabledTersioMcpEntry('omp')).toMatchObject({ args: ['mcp', '--dashboard', '--port', '4567'] });
    writeFileSync(file, '{"mcpServers":{"tersio":{"args":["mcp","--dashboard"]}},"disabledServers":["tersio"]}');
    expect(enabledTersioMcpEntry('omp')).toBeNull();
    writeFileSync(file, '{"mcpServers":{"tersio":{"args":["mcp","--dashboard"],"enabled":false}}}');
    expect(enabledTersioMcpEntry('omp')).toBeNull();
    writeFileSync(file, '{"mcpServers":{"other":{"args":["--dashboard"]}}}');
    expect(enabledTersioMcpEntry('omp')).toBeNull();
  });
});

/**
 * The entry, in whichever shape this machine produces: bun on PATH runs the entry point directly,
 * and a machine without it gets the installed bin's node shebang.
 */
function expectTersioCommand(command: string, args: string[], profile?: string): void {
  const tail = ['mcp', ...(profile ? [`--tersio-omp-profile=${profile}`] : [])];
  if (/bun(\.exe)?$/.test(command)) {
    expect(args[0]).toMatch(/tersio\.(js|ts)$/);
    expect(args.slice(1)).toEqual(tail);
    return;
  }
  expect(command).toMatch(/tersio(\.cmd|\.exe|\.js)?$/);
  expect(args).toEqual(tail);
}

test('omp gets one Tersio MCP entry, and another server survives', () => {
  withHome((home) => {
    const file = path.join(home, '.omp', 'agent', 'mcp.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ mcpServers: { other: { command: 'other' } } }), 'utf8');
    expect(tersioMcpConfigured('omp')).toBe(false);
    expect(ensureTersioMcp('omp')).toBe(true);
    expect(tersioMcpConfigured('omp')).toBe(true);
    const data = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers: Record<string, unknown> };
    expect(data.mcpServers.other).toEqual({ command: 'other' });
    const tersio = data.mcpServers.tersio as { command: string; args: string[]; enabled: boolean };
    expect(tersio.enabled).toBe(true);
    expectTersioCommand(tersio.command, tersio.args, 'default');
    expect(tersioMcpFile('omp')).toBe(file);
    // A second install is idempotent.
    const before = readFileSync(file, 'utf8');
    expect(ensureTersioMcp('omp')).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(removeTersioMcp('omp')).toBe(true);
    expect(tersioMcpConfigured('omp')).toBe(false);
  });
});

test('pi and pig share the same mcpServers shape', () => {
  withHome((home) => {
    const saved = {
      PIG_HOME: process.env.PIG_HOME,
      PIG_CODING_AGENT_DIR: process.env.PIG_CODING_AGENT_DIR,
      PIG_USE_PI_DIRS: process.env.PIG_USE_PI_DIRS,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    };
    process.env.PIG_HOME = path.join(home, 'pig');
    delete process.env.PIG_CODING_AGENT_DIR;
    delete process.env.PIG_USE_PI_DIRS;
    delete process.env.XDG_CONFIG_HOME;
    try {
      expect(tersioMcpSupported('pi')).toBe(true);
      expect(tersioMcpSupported('pig')).toBe(true);
      expect(ensureTersioMcp('pi')).toBe(true);
      expect(ensureTersioMcp('pig')).toBe(true);
      const pi = JSON.parse(readFileSync(tersioMcpFile('pi') as string, 'utf8')) as {
        mcpServers: Record<string, unknown>;
      };
      const pig = JSON.parse(readFileSync(tersioMcpFile('pig') as string, 'utf8')) as {
        mcpServers: Record<string, unknown>;
      };
      for (const servers of [pi.mcpServers, pig.mcpServers]) {
        const tersio = servers.tersio as { command: string; args: string[]; enabled: boolean };
        expect(tersio.enabled).toBe(true);
        expectTersioCommand(tersio.command, tersio.args);
      }
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

test('a Tokenfold entry is preserved during installation and removal', () => {
  withHome((home) => {
    const file = path.join(home, '.omp', 'agent', 'mcp.json');
    mkdirSync(path.dirname(file), { recursive: true });
    const tokenfold = { command: 'tokenfold', args: ['mcp'], env: { CUSTOM: '1' } };
    writeFileSync(file, JSON.stringify({ mcpServers: { tokenfold }, disabledServers: ['tokenfold'] }), 'utf8');
    expect(ensureTersioMcp('omp')).toBe(true);
    let data = JSON.parse(readFileSync(file, 'utf8'));
    expect(data.mcpServers.tokenfold).toEqual(tokenfold);
    expect(data.mcpServers.tersio).toBeDefined();
    expect(data.disabledServers).toEqual(['tokenfold']);
    expect(removeTersioMcp('omp')).toBe(true);
    data = JSON.parse(readFileSync(file, 'utf8'));
    expect(data.mcpServers.tokenfold).toEqual(tokenfold);
    expect(data.disabledServers).toEqual(['tokenfold']);
  });
});

test('installing a previously disabled OMP server preserves its denylist', () => {
  withHome((home) => {
    const file = path.join(home, '.omp', 'agent', 'mcp.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ disabledServers: ['tersio', 'other'], mcpServers: {} }), 'utf8');
    expect(ensureTersioMcp('omp')).toBe(true);
    const data = JSON.parse(readFileSync(file, 'utf8'));
    expect(data.disabledServers).toEqual(['tersio', 'other']);
    expect(data.mcpServers.tersio).toBeDefined();
    expect(tersioMcpMissingPath('omp')).toBeNull();
  });
});

test('an OMP agent directory override does not invent a profile selector', () => {
  withHome((home) => {
    vi.stubEnv('PI_CODING_AGENT_DIR', path.join(home, 'custom-agent'));
    expect(ensureTersioMcp('omp')).toBe(true);
    const file = path.join(home, 'custom-agent', 'mcp.json');
    const entry = JSON.parse(readFileSync(file, 'utf8')).mcpServers.tersio;
    expectTersioCommand(entry.command, entry.args);
  });
});

test.each(['binary', 'source', 'installed'])(
  'updates a generated OMP %s launch without changing its settings',
  (kind) => {
    withHome((home) => {
      vi.stubEnv('OMP_PROFILE', 'work');
      vi.stubEnv('PATH', path.join(home, 'empty-bin'));
      const file = path.join(home, '.omp', 'profiles', 'work', 'agent', 'mcp.json');
      mkdirSync(path.dirname(file), { recursive: true });
      const source = fileURLToPath(new URL('../../tersio.ts', import.meta.url));
      const installed = path.join(home, 'node_modules', '@krtclcdy', 'tersio', 'dist', 'tersio.js');
      const command = kind === 'binary' ? 'tersio' : 'bun';
      const args = kind === 'binary' ? ['mcp'] : [kind === 'source' ? source : installed, 'mcp'];
      if (kind === 'source') args.push('--tersio-omp-profile=old');
      const server = { command, args, enabled: false };
      const before = { disabledServers: ['tersio'], mcpServers: { tersio: server, other: { command: 'other' } } };
      writeFileSync(file, JSON.stringify(before), 'utf8');
      expect(ensureTersioMcp('omp')).toBe(true);
      const after = JSON.parse(readFileSync(file, 'utf8'));
      expect(after.disabledServers).toEqual(['tersio']);
      expect(after.mcpServers.other).toEqual({ command: 'other' });
      expect(after.mcpServers.tersio).toEqual({
        ...server,
        args: [...args.filter((arg) => !arg.startsWith('--tersio-omp-profile=')), '--tersio-omp-profile=work'],
      });
      const text = readFileSync(file, 'utf8');
      expect(ensureTersioMcp('omp')).toBe(true);
      expect(readFileSync(file, 'utf8')).toBe(text);
    });
  },
);

test('OMP profile migration preserves comments inside the arguments array', () => {
  withHome((home) => {
    vi.stubEnv('OMP_PROFILE', 'work');
    const file = path.join(home, '.omp', 'profiles', 'work', 'agent', 'mcp.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '{"mcpServers":{"tersio":{"command":"tersio","args":["mcp" /* keep */]}}}', 'utf8');
    expect(ensureTersioMcp('omp')).toBe(true);
    let text = readFileSync(file, 'utf8');
    expect(text).toContain('/* keep */');
    expect(JSON.parse(text.replace(/\/\*.*?\*\//g, '')).mcpServers.tersio.args).toEqual([
      'mcp',
      '--tersio-omp-profile=work',
    ]);
    writeFileSync(file, text.replace('--tersio-omp-profile=work', '--tersio-omp-profile=old'), 'utf8');
    expect(ensureTersioMcp('omp')).toBe(true);
    text = readFileSync(file, 'utf8');
    expect(text).toContain('/* keep */');
    expect(JSON.parse(text.replace(/\/\*.*?\*\//g, '')).mcpServers.tersio.args).toEqual([
      'mcp',
      '--tersio-omp-profile=work',
    ]);
  });
});

test('OMP does not discard an existing selector when its host does not expose a profile', () => {
  withHome((home) => {
    const dir = path.join(home, '.omp', 'profiles', 'work', 'agent');
    const file = path.join(dir, 'mcp.json');
    mkdirSync(dir, { recursive: true });
    const before = JSON.stringify({
      mcpServers: { tersio: { command: 'tersio', args: ['mcp', '--tersio-omp-profile=work'] } },
    });
    writeFileSync(file, before, 'utf8');
    setOmpHostPaths(dir);
    try {
      expect(ensureTersioMcp('omp')).toBe(true);
      expect(readFileSync(file, 'utf8')).toBe(before);
    } finally {
      setOmpHostPaths(null);
    }
  });
});

test('OMP leaves custom launchers and arguments untouched', () => {
  withHome((home) => {
    vi.stubEnv('OMP_PROFILE', 'work');
    vi.stubEnv('PATH', path.join(home, 'empty-bin'));
    const file = path.join(home, '.omp', 'profiles', 'work', 'agent', 'mcp.json');
    mkdirSync(path.dirname(file), { recursive: true });
    for (const server of [
      { command: path.join(home, 'custom', 'tersio'), args: ['mcp'] },
      { command: 'bun', args: [path.join(home, 'custom', 'tersio.ts'), 'mcp'] },
      { command: 'tersio', args: ['mcp', '--custom'] },
      { command: 'tersio', args: ['mcp'], env: { OMP_PROFILE: 'custom' } },
      { command: 'tersio', args: ['mcp'], cwd: path.join(home, 'custom') },
      { command: 'custom', args: ['mcp'] },
    ]) {
      const before = JSON.stringify({ mcpServers: { tersio: server } });
      writeFileSync(file, before, 'utf8');
      expect(ensureTersioMcp('omp')).toBe(true);
      expect(readFileSync(file, 'utf8')).toBe(before);
    }
  });
});

test('OpenCode JSON comments survive adding and removing a server', () => {
  withHome((home) => {
    const file = path.join(home, '.config', 'opencode', 'opencode.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      '{\n  // keep theme\n  "theme": "dark",\n  "mcp": {\n    // keep the other server\n    "other": {"type":"local","command":["other"]}\n  }\n}\n',
      'utf8',
    );
    expect(ensureTersioMcp('opencode')).toBe(true);
    expect(removeTersioMcp('opencode')).toBe(true);
    const after = readFileSync(file, 'utf8');
    expect(after).toContain('// keep theme');
    expect(after).toContain('// keep the other server');
    expect(JSON.parse(after.replace(/^\s*\/\/.*$/gm, '')).mcp.other).toEqual({ type: 'local', command: ['other'] });
  });
});

test('adding to an empty OpenCode JSON server map keeps strict JSON valid', () => {
  withHome((home) => {
    const file = path.join(home, '.config', 'opencode', 'opencode.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '{"mcp":{}}\n', 'utf8');
    expect(ensureTersioMcp('opencode')).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8')).mcp.tersio).toBeDefined();
  });
});

test('OpenCode legacy config comments survive removing a server', () => {
  withHome((home) => {
    const file = path.join(home, '.config', 'opencode', 'config.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      '{\n  // keep this\n  "mcp": {"tersio":{"type":"local","command":["custom"]},"other":{"type":"local","command":["other"]}}\n}\n',
      'utf8',
    );
    expect(removeTersioMcp('opencode')).toBe(true);
    const after = readFileSync(file, 'utf8');
    expect(after).toContain('// keep this');
    expect(JSON.parse(after.replace(/^\s*\/\/.*$/gm, '')).mcp.other).toEqual({ type: 'local', command: ['other'] });
  });
});

test('opencode gets a local command entry but keeps its other servers', () => {
  withHome((home) => {
    const file = path.join(home, '.config', 'opencode', 'opencode.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ mcp: { other: { type: 'local', command: ['other'] } } }), 'utf8');
    expect(ensureTersioMcp('opencode')).toBe(true);
    expect(tersioMcpConfigured('opencode')).toBe(true);
    const data = JSON.parse(readFileSync(file, 'utf8')) as { mcp: Record<string, unknown> };
    expect(data.mcp.other).toBeDefined();
    const tersio = data.mcp.tersio as { type: string; command: string[]; enabled: boolean };
    expect(tersio.type).toBe('local');
    expect(tersio.enabled).toBe(true);
    expectTersioCommand(tersio.command[0], tersio.command.slice(1));
    expect(removeTersioMcp('opencode')).toBe(true);
    expect(tersioMcpConfigured('opencode')).toBe(false);
  });
});

test('a malformed config is never overwritten', () => {
  withHome((home) => {
    const file = path.join(home, '.omp', 'agent', 'mcp.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '{ not json', 'utf8');
    expect(ensureTersioMcp('omp')).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('{ not json');
  });
});

test('an opencode .jsonc keeps its comments when the entry is added', () => {
  withHome((home) => {
    const file = path.join(home, '.config', 'opencode', 'opencode.jsonc');
    mkdirSync(path.dirname(file), { recursive: true });
    const before = [
      '{',
      '  // the theme this user picked',
      '  "theme": "tersio",',
      '  "mcp": {',
      '    // a server Tersio must not touch',
      '    "other": { "type": "local", "command": ["other"] }',
      '  }',
      '}',
      '',
    ].join('\n');
    writeFileSync(file, before, 'utf8');
    expect(ensureTersioMcp('opencode')).toBe(true);
    const after = readFileSync(file, 'utf8');
    expect(after).toContain('// the theme this user picked');
    expect(after).toContain('// a server Tersio must not touch');
    const parsed = JSON.parse(after.replace(/^\s*\/\/.*$/gm, '')) as { mcp: Record<string, unknown> };
    expect(parsed.mcp.other).toBeDefined();
    expect(parsed.mcp.tersio).toBeDefined();
    expect(removeTersioMcp('opencode')).toBe(true);
    const removed = readFileSync(file, 'utf8');
    expect(removed).toContain('// the theme this user picked');
    expect(JSON.parse(removed.replace(/^\s*\/\/.*$/gm, ''))).toHaveProperty('mcp.other');
  });
});

test('a .jsonc without an mcp key gets one inserted after the root brace', () => {
  withHome((home) => {
    const file = path.join(home, '.config', 'opencode', 'opencode.jsonc');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '{\n  // only a theme\n  "theme": "tersio"\n}\n', 'utf8');
    expect(ensureTersioMcp('opencode')).toBe(true);
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('// only a theme');
    const parsed = JSON.parse(text.replace(/^\s*\/\/.*$/gm, '')) as { theme: string; mcp: Record<string, unknown> };
    expect(parsed.theme).toBe('tersio');
    expect(parsed.mcp.tersio).toBeDefined();
  });
});

test('spliceTopLevelKey replaces only its own key', () => {
  const text = '{\n  "a": 1,\n  "mcp": { "x": true },\n  "b": [1, 2]\n}\n';
  const out = spliceTopLevelKey(text, 'mcp', { y: false });
  expect(out).not.toBeNull();
  const parsed = JSON.parse(out as string) as Record<string, unknown>;
  expect(parsed.a).toBe(1);
  expect(parsed.mcp).toEqual({ y: false });
  expect(parsed.b).toEqual([1, 2]);
});

test('dsh reports the MCP entry its bundle already mounts', () => {
  withHome((home) => {
    expect(tersioMcpSupported('dsh')).toBe(false);
    expect(ensureTersioMcp('dsh')).toBe(false);
    expect(tersioMcpConfigured('dsh')).toBe(false);
    const file = path.join(home, '.dsh', 'profiles', 'web', 'package.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@krtclcdy/tersio'] } } }),
      'utf8',
    );
    expect(tersioMcpConfigured('dsh')).toBe(true);
  });
});

test('a source checkout registers its own MCP entry instead of the global installation', () => {
  withHome((home) => {
    const binDir = path.join(home, 'bin');
    mkdirSync(binDir, { recursive: true });
    const bun = path.join(binDir, process.platform === 'win32' ? 'bun.exe' : 'bun');
    writeFileSync(bun, '', { mode: 0o755 });
    const previousPath = process.env.PATH;
    process.env.PATH = binDir;
    try {
      expect(ensureTersioMcp('omp')).toBe(true);
      const file = path.join(home, '.omp', 'agent', 'mcp.json');
      const config = JSON.parse(readFileSync(file, 'utf8')) as {
        mcpServers: { tersio: { command: string; args: string[] } };
      };
      expect(config.mcpServers.tersio.command).toBe(bun);
      expect(config.mcpServers.tersio.args).toEqual([
        fileURLToPath(new URL('../../tersio.ts', import.meta.url)),
        'mcp',
        '--tersio-omp-profile=default',
      ]);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });
});

test.each(['json', 'jsonc'])('existing custom MCP entry and disabled state survive %s installation', (extension) => {
  withHome((home) => {
    const file = path.join(home, '.config', 'opencode', `opencode.${extension}`);
    mkdirSync(path.dirname(file), { recursive: true });
    const before =
      extension === 'json'
        ? `${JSON.stringify(
            {
              mcp: { tersio: { type: 'local', command: ['custom', '/custom/output'], enabled: false } },
            },
            null,
            2,
          )}\n`
        : [
            '{',
            '  "mcp": {',
            '    "tersio": {',
            '      // Keep the custom launcher and this comment.',
            '      "type": "local",',
            '      "command": ["custom", "/custom/output"],',
            '      "enabled": false',
            '    }',
            '  }',
            '}',
            '',
          ].join('\n');
    writeFileSync(file, before, 'utf8');
    expect(ensureTersioMcp('opencode')).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });
});

test('MCP diagnostics report only missing absolute literal launch paths', () => {
  withHome((home) => {
    const file = path.join(home, '.omp', 'agent', 'mcp.json');
    mkdirSync(path.dirname(file), { recursive: true });
    const missing = path.join(home, 'old', 'tersio');
    const missingScript = path.join(home, 'old', 'tersio.js');
    const script = path.join(home, 'tersio.js');
    writeFileSync(script, '', 'utf8');
    const check = (server: unknown): string | null => {
      writeFileSync(file, JSON.stringify({ mcpServers: { tersio: server } }), 'utf8');
      return tersioMcpMissingPath('omp');
    };
    expect(check({ command: missing, args: ['mcp'] })).toBe(missing);
    expect(check({ command: 'node', args: [missingScript, 'mcp'] })).toBe(missingScript);
    expect(check({ command: 'bun', args: [script, 'mcp'] })).toBeNull();
    expect(check({ command: process.execPath, args: ['mcp'] })).toBeNull();
    expect(check({ command: 'custom', args: [missingScript] })).toBeNull();
    expect(check({ command: './tersio', args: ['mcp'] })).toBeNull();
    expect(check({ command: path.join(home, '${BUN}', 'bun') })).toBeNull();
    expect(check({ command: path.join(home, '{env:BUN}', 'bun') })).toBeNull();
    expect(check({ type: 'remote', command: missing })).toBeNull();
    expect(check({ command: null })).toBeNull();
  });
});

test('MCP diagnostics understand OpenCode command arrays and ignore unknown filesystem errors', () => {
  withHome((home) => {
    const file = path.join(home, '.config', 'opencode', 'opencode.jsonc');
    mkdirSync(path.dirname(file), { recursive: true });
    const missing = path.join(home, 'old', 'tersio.js');
    writeFileSync(
      file,
      `{\n  // user config\n  "mcp": {"tersio": {"type": "local", "command": ["bun", ${JSON.stringify(missing)}, "mcp"]}}\n}\n`,
      'utf8',
    );
    expect(tersioMcpMissingPath('opencode')).toBe(missing);
    const stat = vi.spyOn(fs, 'statSync').mockImplementation(() => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    });
    try {
      expect(tersioMcpMissingPath('opencode')).toBeNull();
    } finally {
      stat.mockRestore();
    }
  });
});

test('a custom JSONC entry, Tokenfold entry and disabled state all survive installation', () => {
  withHome((home) => {
    const file = path.join(home, '.config', 'opencode', 'opencode.jsonc');
    mkdirSync(path.dirname(file), { recursive: true });
    const before = [
      '{',
      '  "mcp": {',
      '    "tersio": {',
      '      // Keep this user launcher.',
      '      "type": "local",',
      '      "command": ["custom", "/custom/output"],',
      '      "enabled": false',
      '    },',
      '    "tokenfold": { "type": "local", "command": ["tokenfold"] },',
      '    "other": { "type": "local", "command": ["other"] }',
      '  }',
      '}',
      '',
    ].join('\n');
    writeFileSync(file, before, 'utf8');
    expect(ensureTersioMcp('opencode')).toBe(true);
    const after = readFileSync(file, 'utf8');
    expect(after).toBe(before);
    expect(after).toContain('// Keep this user launcher.');
    const data = JSON.parse(after.replace(/^\s*\/\/.*$/gm, '')) as {
      mcp: Record<string, unknown>;
    };
    expect(data.mcp.tersio).toEqual({ type: 'local', command: ['custom', '/custom/output'], enabled: false });
    expect(data.mcp.tokenfold).toEqual({ type: 'local', command: ['tokenfold'] });
    expect(data.mcp.other).toEqual({ type: 'local', command: ['other'] });
  });
});

test('MCP diagnostics identify paths below a file instead of a directory', () => {
  withHome((home) => {
    const file = path.join(home, '.omp', 'agent', 'mcp.json');
    mkdirSync(path.dirname(file), { recursive: true });
    const parent = path.join(home, 'not-a-directory');
    writeFileSync(parent, '', 'utf8');
    const missing = path.join(parent, 'tersio');
    writeFileSync(file, JSON.stringify({ mcpServers: { tersio: { command: missing } } }), 'utf8');
    expect(tersioMcpMissingPath('omp')).toBe(missing);
  });
});

test.each([
  [{ enabled: false }, []],
  [{ enabled: true }, ['tersio']],
])('disabled MCP registrations remain present and skip launcher diagnostics', (server, disabledServers) => {
  withHome((home) => {
    const file = path.join(home, '.omp', 'agent', 'mcp.json');
    mkdirSync(path.dirname(file), { recursive: true });
    const before = JSON.stringify({
      mcpServers: { tersio: { ...server, command: path.join(home, 'missing', 'tersio') } },
      disabledServers,
    });
    writeFileSync(file, before, 'utf8');
    expect(tersioMcpConfigured('omp')).toBe(true);
    expect(tersioMcpMissingPath('omp')).toBeNull();
    expect(ensureTersioMcp('omp')).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });
});

test('OMP enabledServers overrides enabled false, but disabledServers takes precedence', () => {
  withHome((home) => {
    const file = path.join(home, '.omp', 'agent', 'mcp.json');
    mkdirSync(path.dirname(file), { recursive: true });
    const missing = path.join(home, 'missing', 'tersio');
    const config = {
      mcpServers: { tersio: { command: missing, enabled: false } },
      enabledServers: ['tersio'],
      disabledServers: [] as string[],
    };
    writeFileSync(file, JSON.stringify(config), 'utf8');
    expect(tersioMcpMissingPath('omp')).toBe(missing);
    config.disabledServers.push('tersio');
    writeFileSync(file, JSON.stringify(config), 'utf8');
    expect(tersioMcpMissingPath('omp')).toBeNull();
  });
});

test('OpenCode MCP honors XDG_CONFIG_HOME without touching the default config', () => {
  withHome((home) => {
    const root = path.join(home, 'xdg');
    vi.stubEnv('XDG_CONFIG_HOME', root);
    const fallback = path.join(home, '.config', 'opencode', 'opencode.json');
    mkdirSync(path.dirname(fallback), { recursive: true });
    const before = JSON.stringify({ mcp: { tersio: { type: 'local', command: ['existing'] } } });
    writeFileSync(fallback, before, 'utf8');
    const dir = path.join(root, 'opencode');
    mkdirSync(dir, { recursive: true });
    const legacy = path.join(dir, 'config.json');
    writeFileSync(legacy, JSON.stringify({ mcp: { tokenfold: { type: 'local', command: ['tokenfold'] } } }), 'utf8');
    const json = path.join(dir, 'opencode.json');
    expect(tersioMcpConfigured('opencode')).toBe(false);
    expect(ensureTersioMcp('opencode')).toBe(true);
    expect(tersioMcpFile('opencode')).toBe(json);
    const jsonc = path.join(dir, 'opencode.jsonc');
    writeFileSync(
      jsonc,
      JSON.stringify({
        mcp: {
          tersio: {
            type: 'local',
            command: [path.join(home, 'missing', 'tersio')],
            enabled: false,
          },
        },
      }),
      'utf8',
    );
    expect(tersioMcpConfigured('opencode')).toBe(true);
    expect(tersioMcpMissingPath('opencode')).toBeNull();
    expect(tersioMcpFile('opencode')).toBe(jsonc);
    expect(removeTersioMcp('opencode')).toBe(true);
    expect(JSON.parse(readFileSync(legacy, 'utf8')).mcp.tokenfold.command).toEqual(['tokenfold']);
    expect(readFileSync(fallback, 'utf8')).toBe(before);
  });
});

test('OpenCode merges all global MCP config files, with JSONC overriding individual fields', () => {
  withHome((home) => {
    const dir = path.join(home, '.config', 'opencode');
    mkdirSync(dir, { recursive: true });
    const config = path.join(dir, 'config.json');
    const json = path.join(dir, 'opencode.json');
    const jsonc = path.join(dir, 'opencode.jsonc');
    const missing = path.join(home, 'old', 'tersio.js');
    const contents = [
      JSON.stringify({ mcp: { tersio: { type: 'local', command: ['bun', 'mcp'], enabled: false } } }),
      JSON.stringify({ mcp: { tersio: { enabled: true }, other: { type: 'local', command: ['other'] } } }),
      `{\n  // override the command and keep the enabled field from JSON\n  "mcp": { "tersio": { "type": "local", "command": ["bun", ${JSON.stringify(missing)}, "mcp"] } }\n}\n`,
    ];
    for (const [file, text] of [
      [config, contents[0]],
      [json, contents[1]],
      [jsonc, contents[2]],
    ]) {
      writeFileSync(file!, text!, 'utf8');
    }
    expect(tersioMcpConfigured('opencode')).toBe(true);
    expect(tersioMcpMissingPath('opencode')).toBe(missing);
    expect(tersioMcpFile('opencode')).toBe(jsonc);
    expect(ensureTersioMcp('opencode')).toBe(true);
    expect([config, json, jsonc].map((file) => readFileSync(file, 'utf8'))).toEqual(contents);
    expect(removeTersioMcp('opencode')).toBe(true);
    expect(tersioMcpConfigured('opencode')).toBe(false);
    expect(JSON.parse(readFileSync(json, 'utf8')).mcp.other).toEqual({ type: 'local', command: ['other'] });
    expect(readFileSync(jsonc, 'utf8')).toContain('// override the command');
  });
});

test('OpenCode respects a higher-priority disabled override without rewriting either file', () => {
  withHome((home) => {
    const dir = path.join(home, '.config', 'opencode');
    mkdirSync(dir, { recursive: true });
    const json = path.join(dir, 'opencode.json');
    const jsonc = path.join(dir, 'opencode.jsonc');
    const first = JSON.stringify({
      mcp: { tersio: { type: 'local', command: [path.join(home, 'missing', 'tersio')], enabled: true } },
    });
    const second = '{\n  // user disabled this server\n  "mcp": { "tersio": { "enabled": false } },\n}\n';
    writeFileSync(json, first, 'utf8');
    writeFileSync(jsonc, second, 'utf8');
    expect(tersioMcpConfigured('opencode')).toBe(true);
    expect(tersioMcpMissingPath('opencode')).toBeNull();
    expect(tersioMcpFile('opencode')).toBe(jsonc);
    expect(ensureTersioMcp('opencode')).toBe(true);
    expect(readFileSync(json, 'utf8')).toBe(first);
    expect(readFileSync(jsonc, 'utf8')).toBe(second);
  });
});

test('OpenCode reports the file that supplied a disabled flag or a missing launcher', () => {
  withHome((home) => {
    const dir = path.join(home, '.config', 'opencode');
    mkdirSync(dir, { recursive: true });
    const json = path.join(dir, 'opencode.json');
    const jsonc = path.join(dir, 'opencode.jsonc');
    const missing = path.join(home, 'missing', 'tersio');
    writeFileSync(
      json,
      JSON.stringify({
        mcp: { tersio: { type: 'local', command: [missing], enabled: true } },
      }),
      'utf8',
    );
    writeFileSync(jsonc, '{"mcp":{"tersio":{"enabled":true}}}', 'utf8');
    expect(tersioMcpMissingPath('opencode')).toBe(missing);
    expect(tersioMcpFile('opencode', missing)).toBe(json);

    writeFileSync(
      json,
      JSON.stringify({
        mcp: { tersio: { type: 'local', command: ['tersio'], enabled: false } },
      }),
      'utf8',
    );
    writeFileSync(jsonc, JSON.stringify({ mcp: { tersio: { type: 'local', command: [missing] } } }), 'utf8');
    expect(tersioMcpMissingPath('opencode')).toBeNull();
    expect(tersioMcpFile('opencode')).toBe(json);
  });
});

test('JSONC removes escaped MCP keys with comments and preserves unrelated values', () => {
  withHome((home) => {
    const file = path.join(home, '.config', 'opencode', 'opencode.jsonc');
    mkdirSync(path.dirname(file), { recursive: true });
    const before =
      '{\n  "\\u006dcp" /* section */: {\n    "\\u0074ersio" /* server */: {"type":"local","command":["custom"]},\n    "other": {"type":"local","command":["other"]},\n  },\n  "theme": "do not strip ,}",\n}\n';
    writeFileSync(file, before, 'utf8');
    expect(tersioMcpConfigured('opencode')).toBe(true);
    expect(removeTersioMcp('opencode')).toBe(true);
    const after = readFileSync(file, 'utf8');
    expect(after).toContain('/* section */');
    expect(after).toContain('"theme": "do not strip ,}"');
    expect(after).toContain('"other": {"type":"local","command":["other"]}');
    expect(tersioMcpConfigured('opencode')).toBe(false);
  });
});

test.each(['opencode.json', 'opencode.jsonc'])('ambiguous removal in %s changes no OpenCode config', (name) => {
  withHome((home) => {
    const dir = path.join(home, '.config', 'opencode');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    const before =
      '{"mcp":{"tersio":{"type":"local","command":["one"]},"tersio":{"type":"local","command":["two"]}}}\n';
    writeFileSync(file, before, 'utf8');
    const other = path.join(dir, name === 'opencode.json' ? 'opencode.jsonc' : 'opencode.json');
    const otherBefore = '{"mcp":{"tersio":{"type":"local","command":["custom"]}}}\n';
    writeFileSync(other, otherBefore, 'utf8');
    expect(removeTersioMcp('opencode')).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(readFileSync(other, 'utf8')).toBe(otherBefore);
  });
});

test('OpenCode removal leaves every file untouched when staging fails', () => {
  withHome((home) => {
    const dir = path.join(home, '.config', 'opencode');
    mkdirSync(dir, { recursive: true });
    const files = ['opencode.json', 'opencode.jsonc'].map((name) => path.join(dir, name));
    const contents = files.map(
      (_, index) => `{"mcp":{"tersio":{"command":["custom-${index}"]},"other":{"enabled":true}}}`,
    );
    files.forEach((file, index) => writeFileSync(file, contents[index]!, 'utf8'));
    const copy = fs.copyFileSync.bind(fs);
    let calls = 0;
    const failure = vi.spyOn(fs, 'copyFileSync').mockImplementation((source, destination, flags) => {
      if (++calls === 3) throw new Error('simulated staging failure');
      return copy(source, destination, flags);
    });
    try {
      expect(removeTersioMcp('opencode')).toBe(false);
    } finally {
      failure.mockRestore();
    }
    expect(files.map((file) => readFileSync(file, 'utf8'))).toEqual(contents);
    expect(fs.readdirSync(dir).toSorted()).toEqual(['opencode.json', 'opencode.jsonc']);
  });
});

test('OpenCode removal rolls back earlier files if a later replacement fails', () => {
  withHome((home) => {
    const dir = path.join(home, '.config', 'opencode');
    mkdirSync(dir, { recursive: true });
    const files = ['opencode.json', 'opencode.jsonc'].map((name) => path.join(dir, name));
    const contents = files.map(
      (_, index) => `{\n  // keep ${index}\n  "mcp": {"tersio":{"command":["custom"]},"other":{"enabled":true}}\n}\n`,
    );
    files.forEach((file, index) => writeFileSync(file, contents[index]!, 'utf8'));
    const rename = fs.renameSync.bind(fs);
    let calls = 0;
    const failure = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (++calls === 2) throw new Error('simulated replacement failure');
      return rename(from, to);
    });
    try {
      expect(removeTersioMcp('opencode')).toBe(false);
    } finally {
      failure.mockRestore();
    }
    expect(files.map((file) => readFileSync(file, 'utf8'))).toEqual(contents);
    expect(fs.readdirSync(dir).toSorted()).toEqual(['opencode.json', 'opencode.jsonc']);
  });
});

test('OpenCode removal preserves a concurrent edit and rolls back earlier replacements', () => {
  withHome((home) => {
    const dir = path.join(home, '.config', 'opencode');
    mkdirSync(dir, { recursive: true });
    const files = ['opencode.json', 'opencode.jsonc'].map((name) => path.join(dir, name));
    const before = '{"mcp":{"tersio":{"command":["custom"]}}}';
    const userEdit = '{"theme":"user edit","mcp":{"tersio":{"command":["custom"]}}}';
    files.forEach((file) => writeFileSync(file, before, 'utf8'));
    const rename = fs.renameSync.bind(fs);
    let calls = 0;
    const concurrent = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      rename(from, to);
      if (++calls === 1) writeFileSync(files[0]!, userEdit, 'utf8');
    });
    try {
      expect(removeTersioMcp('opencode')).toBe(false);
    } finally {
      concurrent.mockRestore();
    }
    expect(readFileSync(files[0]!, 'utf8')).toBe(userEdit);
    expect(readFileSync(files[1]!, 'utf8')).toBe(before);
  });
});

test('OpenCode removal saves the original if rollback also fails', () => {
  withHome((home) => {
    const dir = path.join(home, '.config', 'opencode');
    mkdirSync(dir, { recursive: true });
    const files = ['opencode.json', 'opencode.jsonc'].map((name) => path.join(dir, name));
    const before = '{"mcp":{"tersio":{"command":["custom"]}}}';
    files.forEach((file) => writeFileSync(file, before, 'utf8'));
    const rename = fs.renameSync.bind(fs);
    let calls = 0;
    const failure = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (++calls > 1) throw new Error('simulated replacement and rollback failure');
      return rename(from, to);
    });
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(removeTersioMcp('opencode')).toBe(false);
      const backup = fs.readdirSync(dir).find((name) => name.startsWith('.tersio-mcp-'));
      expect(backup).toBeDefined();
      expect(readFileSync(path.join(dir, backup!, 'original'), 'utf8')).toBe(before);
      expect(report).toHaveBeenCalled();
    } finally {
      failure.mockRestore();
      report.mockRestore();
    }
  });
});

test.skipIf(process.platform === 'win32')('OpenCode removal preserves config symlinks and permissions', () => {
  withHome((home) => {
    const dir = path.join(home, '.config', 'opencode');
    mkdirSync(dir, { recursive: true });
    const target = path.join(dir, 'shared.json');
    const file = path.join(dir, 'opencode.json');
    writeFileSync(target, '{"mcp":{"tersio":{"command":["custom"]},"other":{"enabled":true}}}', { mode: 0o640 });
    fs.chmodSync(target, 0o640);
    fs.symlinkSync(target, file);
    expect(removeTersioMcp('opencode')).toBe(true);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(fs.statSync(target).mode & 0o777).toBe(0o640);
    expect(JSON.parse(readFileSync(target, 'utf8')).mcp).toEqual({ other: { enabled: true } });
  });
});

test('OpenCode ignores relative XDG_CONFIG_HOME', () => {
  withHome((home) => {
    vi.stubEnv('XDG_CONFIG_HOME', 'relative-config');
    expect(tersioMcpFile('opencode')).toBe(path.join(home, '.config', 'opencode', 'opencode.json'));
  });
});

test('invalid OpenCode MCP sections and unterminated comments are not overwritten', () => {
  withHome((home) => {
    const file = path.join(home, '.config', 'opencode', 'opencode.jsonc');
    mkdirSync(path.dirname(file), { recursive: true });
    for (const before of ['{"mcp": null}\n', '{"mcp": {}} /* unterminated']) {
      writeFileSync(file, before, 'utf8');
      expect(ensureTersioMcp('opencode')).toBe(false);
      expect(readFileSync(file, 'utf8')).toBe(before);
    }
  });
});

test('OpenCode keeps a JSONC-only Tersio registration and both unrelated Tokenfold entries', () => {
  withHome((home) => {
    const dir = path.join(home, '.config', 'opencode');
    mkdirSync(dir, { recursive: true });
    const json = path.join(dir, 'opencode.json');
    const jsonc = path.join(dir, 'opencode.jsonc');
    const first = JSON.stringify({ mcp: { tokenfold: { type: 'local', command: ['tokenfold-json'] } } });
    const second =
      '{\n  // keep this comment\n  "mcp": {\n    "tersio": {"type":"local","command":["custom"]},\n    "tokenfold": {"type":"local","command":["tokenfold-jsonc"]}\n  }\n}\n';
    writeFileSync(json, first, 'utf8');
    writeFileSync(jsonc, second, 'utf8');
    expect(tersioMcpConfigured('opencode')).toBe(true);
    expect(ensureTersioMcp('opencode')).toBe(true);
    expect(readFileSync(json, 'utf8')).toBe(first);
    expect(readFileSync(jsonc, 'utf8')).toBe(second);
    expect(removeTersioMcp('opencode')).toBe(true);
    expect(readFileSync(json, 'utf8')).toBe(first);
    const after = readFileSync(jsonc, 'utf8');
    expect(after).toContain('// keep this comment');
    expect(JSON.parse(after.replace(/^\s*\/\/.*$/gm, '')).mcp.tokenfold).toEqual({
      type: 'local',
      command: ['tokenfold-jsonc'],
    });
    expect(tersioMcpConfigured('opencode')).toBe(false);
  });
});

test.each(['{,}', '{"mcp": {,}}', '{"other": [,]}', '{"other": [1,,]}'])(
  'OpenCode refuses malformed JSONC %s without changing any config',
  (invalid) => {
    withHome((home) => {
      const dir = path.join(home, '.config', 'opencode');
      mkdirSync(dir, { recursive: true });
      const json = path.join(dir, 'opencode.json');
      const jsonc = path.join(dir, 'opencode.jsonc');
      const valid = '{"mcp":{"tersio":{"type":"local","command":["tersio","mcp"]},"other":{}}}';
      writeFileSync(json, valid);
      writeFileSync(jsonc, invalid);
      expect(ensureTersioMcp('opencode')).toBe(false);
      expect(removeTersioMcp('opencode')).toBe(false);
      expect(readFileSync(json, 'utf8')).toBe(valid);
      expect(readFileSync(jsonc, 'utf8')).toBe(invalid);
    });
  },
);

test.each(['', ' \n\t'])('OpenCode can install into an empty config: %j', (empty) => {
  withHome((home) => {
    const file = path.join(home, '.config', 'opencode', 'opencode.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, empty);
    expect(ensureTersioMcp('opencode')).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8')).mcp.tersio).toBeDefined();
    expect(removeTersioMcp('opencode')).toBe(true);
  });
});

test('a stale MCP entry is detected and repointed, keeping its flags and denylist', () => {
  withHome((home) => {
    vi.stubEnv('PATH', path.join(home, 'empty-bin'));
    const file = path.join(home, '.omp', 'agent', 'mcp.json');
    mkdirSync(path.dirname(file), { recursive: true });
    const stale = path.join(home, 'node_modules', '@krtclcdy', 'tersio', 'dist', 'tersio.js');
    mkdirSync(path.dirname(stale), { recursive: true });
    writeFileSync(stale, '', 'utf8');
    writeFileSync(
      file,
      JSON.stringify({
        disabledServers: ['tersio'],
        mcpServers: { tersio: { command: 'bun', args: [stale, 'mcp', '--dashboard'], enabled: false } },
      }),
      'utf8',
    );
    expect(tersioMcpStale('omp')).toBe(true);
    expect(repointTersioMcp('omp')).toBe(true);
    const after = JSON.parse(readFileSync(file, 'utf8'));
    // The user's flags and the denylist survive; only the launcher changes.
    expect(after.disabledServers).toEqual(['tersio']);
    expect(after.mcpServers.tersio.enabled).toBe(false);
    expect(after.mcpServers.tersio.args).toContain('--dashboard');
    expect(after.mcpServers.tersio.args.join(' ')).not.toContain(stale);
    expect(tersioMcpStale('omp')).toBe(false);
  });
});

test('a different Tersio checkout is repointed without taking over unrelated scripts', () => {
  withHome((home) => {
    vi.stubEnv('PATH', path.join(home, 'empty-bin'));
    const file = path.join(home, '.omp', 'agent', 'mcp.json');
    const checkout = path.join(home, 'checkout');
    const script = path.join(checkout, 'tersio.ts');
    mkdirSync(path.dirname(file), { recursive: true });
    mkdirSync(checkout, { recursive: true });
    writeFileSync(script, '');
    const entry = JSON.stringify({
      mcpServers: { tersio: { command: 'bun', args: [script, 'mcp', '--dashboard'], enabled: false } },
    });
    writeFileSync(file, entry);
    writeFileSync(path.join(checkout, 'package.json'), JSON.stringify({ name: 'unrelated', bin: 'dist/tersio.js' }));
    expect(tersioMcpStale('omp')).toBe(false);
    expect(repointTersioMcp('omp')).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(entry);

    writeFileSync(
      path.join(checkout, 'package.json'),
      JSON.stringify({ name: '@krtclcdy/tersio', bin: { tersio: 'other.js' } }),
    );
    expect(tersioMcpStale('omp')).toBe(true);
    expect(repointTersioMcp('omp')).toBe(true);
    const updated = JSON.parse(readFileSync(file, 'utf8')).mcpServers.tersio;
    expect(updated.args).toContain('--dashboard');
    expect(updated.args).not.toContain(script);
    expect(updated.enabled).toBe(false);
    expect(tersioMcpStale('omp')).toBe(false);
  });
});

test('an entry the install just wrote is never stale, and repointing it writes nothing', () => {
  withHome((home) => {
    vi.stubEnv('PATH', path.join(home, 'empty-bin'));
    // The standard shape: entry() appends the profile tail on every write.
    expect(ensureTersioMcp('omp')).toBe(true);
    const file = tersioMcpFile('omp')!;
    const written = readFileSync(file, 'utf8');
    expect(JSON.parse(written).mcpServers.tersio.args).toContain('--tersio-omp-profile=default');
    // The tail is refreshOmpProfile's; comparing it made every entry stale forever.
    expect(tersioMcpStale('omp')).toBe(false);
    expect(repointTersioMcp('omp')).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(written);
  });
});

test('a profile tail before a documented flag is still recognised and repointed', () => {
  withHome((home) => {
    vi.stubEnv('PATH', path.join(home, 'empty-bin'));
    const file = path.join(home, '.omp', 'agent', 'mcp.json');
    mkdirSync(path.dirname(file), { recursive: true });
    const stale = path.join(home, 'node_modules', '@krtclcdy', 'tersio', 'dist', 'tersio.js');
    mkdirSync(path.dirname(stale), { recursive: true });
    writeFileSync(stale, '', 'utf8');
    // A hand edit that appends a flag after the tail entry() wrote last.
    for (const flags of [['--dashboard'], ['--dashboard', '--open'], ['--port', '4567', '--dashboard']]) {
      writeFileSync(
        file,
        JSON.stringify({
          mcpServers: { tersio: { command: 'bun', args: [stale, 'mcp', '--tersio-omp-profile=default', ...flags] } },
        }),
        'utf8',
      );
      expect(tersioMcpStale('omp'), `flags ${flags.join(' ')}`).toBe(true);
      expect(repointTersioMcp('omp')).toBe(true);
      const after = JSON.parse(readFileSync(file, 'utf8')).mcpServers.tersio.args as string[];
      // One tail, last, where entry() puts it, with the user's flags kept in order before it.
      expect(after.filter((arg) => arg.startsWith('--tersio-omp-profile='))).toEqual(['--tersio-omp-profile=default']);
      expect(after.at(-1)).toBe('--tersio-omp-profile=default');
      // The flags sit between 'mcp' and the tail, whatever launch() chose for the command.
      const mcpAt = after.indexOf('mcp');
      expect(after.slice(mcpAt + 1, -1)).toEqual(flags);
      expect(tersioMcpStale('omp')).toBe(false);
    }
  });
});

test('a profile tail before a flag is migrated to exactly one tail, last', () => {
  withHome((home) => {
    vi.stubEnv('OMP_PROFILE', 'work');
    vi.stubEnv('PATH', path.join(home, 'empty-bin'));
    // The profile decides the file, so this is the one the entry lives in.
    const file = path.join(home, '.omp', 'profiles', 'work', 'agent', 'mcp.json');
    mkdirSync(path.dirname(file), { recursive: true });
    // A hand edit: the flag went after the tail entry() wrote last.
    writeFileSync(
      file,
      '{"mcpServers":{"tersio":{"command":"tersio","args":["mcp","--tersio-omp-profile=old","--dashboard"]}}}',
      'utf8',
    );
    expect(ensureTersioMcp('omp')).toBe(true);
    const args = JSON.parse(readFileSync(file, 'utf8')).mcpServers.tersio.args as string[];
    // Appending a second tail would have kept the stale profile in the array.
    expect(args.filter((arg) => arg.startsWith('--tersio-omp-profile='))).toEqual(['--tersio-omp-profile=work']);
    expect(args.at(-1)).toBe('--tersio-omp-profile=work');
    expect(args).toContain('--dashboard');
  });
});

test('a stranded profile tail keeps the comments inside the argument array', () => {
  withHome((home) => {
    vi.stubEnv('OMP_PROFILE', 'work');
    vi.stubEnv('PATH', path.join(home, 'empty-bin'));
    const file = path.join(home, '.omp', 'profiles', 'work', 'agent', 'mcp.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      `{
  "mcpServers": {
    "tersio": {
      "command": "tersio",
      "args": [
        "mcp",
        // the dashboard flag stays
        "--tersio-omp-profile=old",
        "--dashboard"
      ]
    }
  }
}
`,
      'utf8',
    );
    expect(ensureTersioMcp('omp')).toBe(true);
    const text = readFileSync(file, 'utf8');
    // The stale tail is removed in place, so its neighbour's comment survives the rewrite.
    expect(text).toContain('// the dashboard flag stays');
    expect(text.match(/--tersio-omp-profile=old/g)).toBeNull();
    expect(text.match(/--tersio-omp-profile=work/g)).toHaveLength(1);
    expect(text.indexOf('--tersio-omp-profile=work')).toBeGreaterThan(text.indexOf('--dashboard'));
  });
});

test('a repoint with no shared tail keeps the block comment between arguments', () => {
  withHome((home) => {
    // A bun on PATH makes the desired entry a four-argument one, like an entry this build wrote:
    // the profile selector moves to the end without changing the length.
    const bin = path.join(home, 'bin');
    mkdirSync(bin, { recursive: true });
    // Both names: launch() asks for `bun.exe` on Windows and plain `bun` elsewhere.
    for (const name of ['bun', 'bun.exe']) writeFileSync(path.join(bin, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    vi.stubEnv('PATH', bin);
    const file = path.join(home, '.omp', 'agent', 'mcp.json');
    mkdirSync(path.dirname(file), { recursive: true });
    const stale = path.join(home, 'node_modules', '@krtclcdy', 'tersio', 'dist', 'tersio.js');
    mkdirSync(path.dirname(stale), { recursive: true });
    writeFileSync(stale, '', 'utf8');
    // The array is reordered, not just shortened: no suffix is shared, so only an element-by-element
    // rewrite can keep the comment that sits before the last argument.
    writeFileSync(
      file,
      `{
  "mcpServers": {
    "tersio": {
      "command": "bun",
      "args": [${JSON.stringify(stale)}, "mcp", "--tersio-omp-profile=default", /* dashboard */ "--dashboard"]
    }
  }
}
`,
      'utf8',
    );
    expect(tersioMcpStale('omp')).toBe(true);
    expect(repointTersioMcp('omp')).toBe(true);
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('/* dashboard */');
    expect(text).not.toContain(stale);
    expect(tersioMcpStale('omp')).toBe(false);
  });
});

test('a duplicate selector before a comment is removed without dropping the comment', () => {
  withHome((home) => {
    vi.stubEnv('OMP_PROFILE', 'work');
    vi.stubEnv('PATH', path.join(home, 'empty-bin'));
    const file = path.join(home, '.omp', 'profiles', 'work', 'agent', 'mcp.json');
    mkdirSync(path.dirname(file), { recursive: true });
    // The last selector has a comment before it: the separator has to be found from the element
    // before it, or the removal gives up and rewrites the whole array.
    writeFileSync(
      file,
      `{
  "mcpServers": {
    "tersio": {
      "command": "tersio",
      "args": ["mcp", "--tersio-omp-profile=old", "--dashboard", /* keep */ "--tersio-omp-profile=old"]
    }
  }
}
`,
      'utf8',
    );
    expect(ensureTersioMcp('omp')).toBe(true);
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('/* keep */');
    expect(text.match(/--tersio-omp-profile=old/g)).toBeNull();
    expect(text.match(/--tersio-omp-profile=work/g)).toHaveLength(1);
  });
});

test('repointing keeps the comments around the entry and the other servers', () => {
  withHome((home) => {
    vi.stubEnv('PATH', path.join(home, 'empty-bin'));
    const file = path.join(home, '.omp', 'agent', 'mcp.json');
    mkdirSync(path.dirname(file), { recursive: true });
    const stale = path.join(home, 'node_modules', '@krtclcdy', 'tersio', 'dist', 'tersio.js');
    mkdirSync(path.dirname(stale), { recursive: true });
    writeFileSync(stale, '', 'utf8');
    // parseJson strips comments, so the entry is readable; the rewrite must not drop them.
    writeFileSync(
      file,
      `{
  // how the server is wired
  "mcpServers": {
    // JSON.stringify: a Windows path holds backslashes that would escape the next character.
    "tersio": { "command": "bun", "args": [${JSON.stringify(stale)}, "mcp", "--dashboard"] },
    "other": { "command": "other" } // stays
  }
}
`,
      'utf8',
    );
    expect(tersioMcpStale('omp')).toBe(true);
    expect(repointTersioMcp('omp')).toBe(true);
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('// how the server is wired');
    expect(text).toContain('// stays');
    const data = JSON.parse(text.replace(/\/\/[^\n]*/g, ''));
    expect(data.mcpServers.other).toEqual({ command: 'other' });
    expect(data.mcpServers.tersio.args).toContain('--dashboard');
  });
});

test('repointing keeps the comments inside the argument array', () => {
  withHome((home) => {
    vi.stubEnv('PATH', path.join(home, 'empty-bin'));
    const file = path.join(home, '.omp', 'agent', 'mcp.json');
    mkdirSync(path.dirname(file), { recursive: true });
    const stale = path.join(home, 'node_modules', '@krtclcdy', 'tersio', 'dist', 'tersio.js');
    mkdirSync(path.dirname(stale), { recursive: true });
    writeFileSync(stale, '', 'utf8');
    writeFileSync(
      file,
      `{
  "mcpServers": {
    "tersio": {
      "command": "bun",
      "args": [
        ${JSON.stringify(stale)},
        "mcp",
        // the dashboard flag stays
        "--dashboard"
      ]
    }
  }
}
`,
      'utf8',
    );
    expect(tersioMcpStale('omp')).toBe(true);
    expect(repointTersioMcp('omp')).toBe(true);
    const text = readFileSync(file, 'utf8');
    // Only the head of the array is rewritten; the kept tail keeps its comments.
    expect(text).toContain('// the dashboard flag stays');
    expect(text).not.toContain(stale);
    expect(text).toContain('--dashboard');
    expect(tersioMcpStale('omp')).toBe(false);
  });
});

test('repointing never creates an entry the user removed', () => {
  withHome((home) => {
    vi.stubEnv('PATH', path.join(home, 'empty-bin'));
    const file = path.join(home, '.omp', 'agent', 'mcp.json');
    mkdirSync(path.dirname(file), { recursive: true });
    const before = '{"mcpServers":{"other":{"command":"other"}}}\n';
    writeFileSync(file, before, 'utf8');
    expect(tersioMcpStale('omp')).toBe(false);
    expect(repointTersioMcp('omp')).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });
});

test('a custom launcher is never repointed', () => {
  withHome((home) => {
    vi.stubEnv('PATH', path.join(home, 'empty-bin'));
    const file = path.join(home, '.omp', 'agent', 'mcp.json');
    mkdirSync(path.dirname(file), { recursive: true });
    const before = '{"mcpServers":{"tersio":{"command":"custom","args":["mcp"]}}}\n';
    writeFileSync(file, before, 'utf8');
    expect(tersioMcpStale('omp')).toBe(false);
    expect(repointTersioMcp('omp')).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });
});
