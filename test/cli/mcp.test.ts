import {describe, expect, test, vi} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import http from 'node:http';
import {mkdtemp, readFile} from 'node:fs/promises';

import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {handleMessage} from '../../cli/mcp.ts';
import {ensureTersioMcp} from '../../extensions/shared/mcp-config.ts';
import {cliEnv, withHome} from '../helpers/env.ts';

// One collector stands in for the wire, so the tests assert what a client receives.
function collector(): { sent: unknown[]; send: (msg: unknown) => void } {
  const sent: unknown[] = [];
  return {
    sent,
    send: (msg: unknown) => {
      sent.push(msg);
    },
  };
}

const call = (
  id: number,
  method: string,
  params?: unknown,
): { jsonrpc: string; id: number; method: string; params?: unknown } => ({
  jsonrpc: '2.0',
  id,
  method,
  ...(params === undefined ? {} : { params }),
});

describe('the MCP server protocol', () => {
  test('initialize answers with the server identity and the version the server speaks', async () => {
    const { sent, send } = collector();
    await handleMessage(
      call(1, 'initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 't', version: '0' } }),
      send,
    );
    expect(sent).toHaveLength(1);
    // The collector holds raw wire objects; one cast names the answer's shape for the reads below.
    const answer = sent[0] as {
      result: { protocolVersion: string; capabilities: Record<string, unknown>; serverInfo: { name: string } };
    };
    // A client asking for an older revision this server knows gets that revision back; anything else
    // falls through to the version the server speaks.
    expect(answer.result.protocolVersion).toBe('2025-03-26');
    expect(answer.result.capabilities.tools).toEqual({});
    expect(answer.result.serverInfo.name).toBe('tersio');
  });

  test('initialize answers an unknown revision with the version the server speaks', async () => {
    const { sent, send } = collector();
    await handleMessage(call(1, 'initialize', { protocolVersion: '1999-01-01' }), send);
    const answer = sent[0] as { result: { protocolVersion: string } };
    expect(answer.result.protocolVersion).toBe('2025-06-18');
  });

  test('tools/list names every tool a client can call', async () => {
    const { sent, send } = collector();
    await handleMessage(call(2, 'tools/list'), send);
    const answer = sent[0] as { result: { tools: Array<{ name: string; description: string }> } };
    expect(answer.result.tools.map((t) => t.name)).toEqual([
      'tersio_stats',
      'tersio_activity',
      'tersio_hosts',
      'tersio_sessions',
      'tersio_modes',
      'tersio_headroom',
      'tersio_codegraph',
    ]);
    const codegraphDescription = answer.result.tools.find((tool) => tool.name === 'tersio_codegraph')?.description;
    expect(codegraphDescription).toContain('symbol definitions');
    expect(codegraphDescription).toContain('exact paths or strings');
    const modesDescription = answer.result.tools.find((tool) => tool.name === 'tersio_modes')?.description;
    expect(modesDescription).toContain('OMP Headroom uses a session-only transport');
    expect(modesDescription).toContain('payload compression without replacing providers');
    expect(modesDescription).toContain('permanent OMP routes stay disabled');
    expect(modesDescription).toContain(
      'discovery, prewarm, judgment, Vertex, and other unsupported APIs may bypass it',
    );
  });

  test('resources list what a client can read without a tool call', async () => {
    const { sent, send } = collector();
    await handleMessage(call(20, 'resources/list'), send);
    const list = sent[0] as { result: { resources: Array<{ uri: string; description: string }> } };
    expect(list.result.resources.map((r) => r.uri)).toEqual(['tersio://settings', 'tersio://hosts']);
    const settingsDescription = list.result.resources.find(
      (resource) => resource.uri === 'tersio://settings',
    )?.description;
    expect(settingsDescription).toContain('not current session state');
    expect(settingsDescription).toContain('OMP Headroom uses a session-only transport');
    expect(settingsDescription).toContain('permanent OMP routes stay disabled');
    await handleMessage(call(21, 'resources/read', { uri: 'tersio://hosts' }), send);
    const read = sent[1] as { result: { contents: Array<{ mimeType: string; text: string }> } };
    expect(read.result.contents[0]?.mimeType).toBe('application/json');
    expect(JSON.parse(read.result.contents[0]!.text)).toBeInstanceOf(Array);
    await handleMessage(call(22, 'resources/read', { uri: 'tersio://nope' }), send);
    expect((sent[2] as { error: { code: number } }).error.code).toBe(-32602);
  });

  test('a bad range and an unknown tool answer with invalid-params', async () => {
    const { sent, send } = collector();
    await handleMessage(call(3, 'tools/call', { name: 'tersio_stats', arguments: { range: 'bogus' } }), send);
    await handleMessage(call(4, 'tools/call', { name: 'nope', arguments: {} }), send);
    const rangeError = sent[0] as { error: { code: number; message: string } };
    const toolError = sent[1] as { error: { code: number; message: string } };
    expect(rangeError.error.code).toBe(-32602);
    expect(rangeError.error.message).toContain('range must be one of');
    expect(toolError.error.code).toBe(-32602);
    expect(toolError.error.message).toContain('unknown tool');
  });

  test('tersio_headroom rejects an action it does not pass through', async () => {
    const { sent, send } = collector();
    await handleMessage(call(9, 'tools/call', { name: 'tersio_headroom', arguments: { action: 'bogus' } }), send);
    const answer = sent[0] as { error: { code: number; message: string } };
    expect(answer.error.code).toBe(-32602);
    expect(answer.error.message).toContain('action must be');
  });

  test('tersio_headroom retrieve fetches the original by hash', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/v1/retrieve' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ hash: 'abc123', original_content: 'the original text' }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const previous = process.env.TERSIO_HEADROOM_PROXY_URL;
    process.env.TERSIO_HEADROOM_PROXY_URL = `http://127.0.0.1:${port}/`;
    try {
      const { sent, send } = collector();
      await handleMessage(
        call(10, 'tools/call', { name: 'tersio_headroom', arguments: { action: 'retrieve', hash: 'abc123' } }),
        send,
      );
      const answer = sent[0] as { result: { content: Array<{ text: string }> } };
      expect(answer.result.content[0].text).toBe('the original text');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (previous === undefined) delete process.env.TERSIO_HEADROOM_PROXY_URL;
      else process.env.TERSIO_HEADROOM_PROXY_URL = previous;
    }
  });

  test('tersio_codegraph names the missing install instead of dying, and keeps the bootstrap running', async () => {
    // A sandboxed home has no bundle, and PI_OFFLINE=1 keeps the bootstrap from reaching npm.
    await withHome(async () => {
      const previousOffline = process.env.PI_OFFLINE;
      process.env.PI_OFFLINE = '1';
      try {
        const { sent, send } = collector();
        await handleMessage(
          call(11, 'tools/call', { name: 'tersio_codegraph', arguments: { query: 'anything', action: 'explore' } }),
          send,
        );
        const answer = sent[0] as { result: { isError?: boolean; content: Array<{ text: string }> } };
        expect(answer.result.isError).toBe(true);
        expect(answer.result.content[0].text).toContain('PI_OFFLINE=1');
        expect(answer.result.content[0].text).toContain('call this tool again in a minute');
      } finally {
        if (previousOffline === undefined) delete process.env.PI_OFFLINE;
        else process.env.PI_OFFLINE = previousOffline;
      }
    });
  });

  test('tersio_codegraph status answers without the bundle instead of installing', async () => {
    await withHome(async () => {
      const { sent, send } = collector();
      await handleMessage(call(12, 'tools/call', { name: 'tersio_codegraph', arguments: { action: 'status' } }), send);
      const answer = sent[0] as { result: { isError?: boolean; content: Array<{ text: string }> } };
      expect(answer.result.isError).toBe(true);
      expect(answer.result.content[0].text).toContain('bundle is not installed');
    });
  });

  test('an unknown method answers with method-not-found, and ping answers empty', async () => {
    const { sent, send } = collector();
    await handleMessage(call(5, 'nonsense/method'), send);
    await handleMessage(call(6, 'ping'), send);
    const methodError = sent[0] as { error: { code: number } };
    const pong = sent[1] as { result: unknown };
    expect(methodError.error.code).toBe(-32601);
    expect(pong.result).toEqual({});
  });

  test('a notification and a malformed method draw no answer', async () => {
    const { sent, send } = collector();
    await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, send);
    await handleMessage({ jsonrpc: '2.0', id: 7, method: 42 }, send);
    expect(sent).toHaveLength(0);
  });
});

test.each(['default', 'work'])(
  'the OMP MCP entry follows the %s profile despite conflicting environment',
  (profile) => {
    withHome((home) => {
      vi.stubEnv('OMP_PROFILE', profile);
      try {
        expect(ensureTersioMcp('omp')).toBe(true);
        const agent =
          profile === 'default'
            ? path.join(home, '.omp', 'agent')
            : path.join(home, '.omp', 'profiles', profile, 'agent');
        const config = JSON.parse(readFileSync(path.join(agent, 'mcp.json'), 'utf8')) as {
          mcpServers: { tersio: { args: string[] } };
        };
        const args = config.mcpServers.tersio.args;
        expect(args.at(-1)).toBe(`--tersio-omp-profile=${profile}`);
        const result = spawnSync(
          process.execPath,
          [fileURLToPath(new URL('../../dist/tersio.js', import.meta.url)), 'mcp', ...args.slice(-1)],
          {
            encoding: 'utf8',
            timeout: 15000,
            env: cliEnv(home, {
              PATH: path.join(home, 'empty-bin'),
              TERSIO_RUNTIME: 'node',
              OMP_PROFILE: profile === 'default' ? 'work' : 'default',
              PI_CODING_AGENT_DIR: path.join(home, 'inherited-agent'),
            }),
            input:
              JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'tersio://hosts' } }) +
              '\n',
          },
        );
        expect(result.status, result.stderr).toBe(0);
        const answer = JSON.parse(result.stdout) as { result: { contents: Array<{ text: string }> } };
        const hosts = JSON.parse(answer.result.contents[0]!.text) as Array<{ id: string; mcp: boolean }>;
        expect(hosts.find((host) => host.id === 'omp')?.mcp).toBe(true);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  },
);

describe('the MCP modes tool', () => {
  const modes = async (args: Record<string, unknown>): Promise<{ text: string; error?: { message: string } }> => {
    const { sent, send } = collector();
    await handleMessage(call(11, 'tools/call', { name: 'tersio_modes', arguments: args }), send);
    const answer = sent[0] as { result?: { content: Array<{ text: string }> }; error?: { message: string } };
    if (answer.error) return { text: '', error: answer.error };
    return { text: answer.result.content[0].text };
  };

  test('an unknown level answers with invalid-params naming the mode', async () => {
    const { error } = await modes({ caveman: 'bogus' });
    expect(error?.message).toContain('caveman must be one of');
  });

  test('saves the OMP session gateway default while preserving shared defaults', async () => {
    await withHome(async (home) => {
      const dir = path.join(home, '.tersio');
      const file = path.join(dir, 'settings.json');
      mkdirSync(dir, { recursive: true });
      const before = JSON.stringify({
        headroomDefault: 'off',
        hosts: { omp: { headroomDefault: 'on' }, pi: { headroomDefault: 'on' } },
      });
      writeFileSync(file, before);
      const oldXdg = process.env.XDG_CONFIG_HOME;
      process.env.XDG_CONFIG_HOME = path.join(home, '.config');
      try {
        const accepted = await modes({ host: 'omp', headroom: 'on', caveman: 'full' });
        expect(accepted.error).toBeUndefined();
        const afterOn = JSON.parse(readFileSync(file, 'utf8'));
        expect(afterOn.headroomDefault).toBe('off');
        expect(afterOn.hosts?.omp?.headroomDefault).toBe('on');
        expect(afterOn.hosts?.pi?.headroomDefault).toBe('on');
        expect(accepted.text).toContain('session-only transport');
        expect(accepted.text).toContain(
          'discovery, prewarm, judgment, Vertex, and other unsupported APIs may bypass it',
        );

        const configured = await modes({ host: 'omp' });
        expect(configured.text).toContain('headroom=on');
        expect(configured.text).toContain('session-only transport');
        expect(configured.text).toContain('configured default only, not current session state');
        expect(configured.text).toContain(
          'discovery, prewarm, judgment, Vertex, and other unsupported APIs may bypass it',
        );
        const pi = await modes({ host: 'pi' });
        expect(pi.text).toContain('headroom=on');
        expect(pi.text).not.toContain('session-only transport');
        expect((await modes({ host: 'omp', headroom: 'off' })).error).toBeUndefined();
        const afterOff = JSON.parse(readFileSync(file, 'utf8'));
        expect(afterOff.headroomDefault).toBe('off');
        expect(afterOff.hosts?.pi?.headroomDefault).toBe('on');
        expect(afterOff.hosts?.omp?.headroomDefault).not.toBe('on');

        const shared = await modes({ headroom: 'on' });
        expect(shared.error).toBeUndefined();
        expect(shared.text).toContain('session-only transport');
        expect(shared.text).toContain('configured default only, not current session state');
        expect(shared.text).toContain('discovery, prewarm, judgment, Vertex, and other unsupported APIs may bypass it');
        expect(JSON.parse(readFileSync(file, 'utf8')).headroomDefault).toBe('on');
        const inherited = await modes({ host: 'omp' });
        expect(inherited.text).toContain('headroom=on');
        expect(inherited.text).toContain('configured default only, not current session state');
        expect(inherited.text).toContain('session-only transport');
      } finally {
        if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = oldXdg;
      }
    });
  });

  test('a single mode overrides its piece of the preset and lands in settings', async () => {
    // Isolated homes, so the write never touches the real settings or the ponytail mirror.
    const home = await mkdtemp(path.join(tmpdir(), 'tersio-modes-'));
    const previousTersio = process.env.TERSIO_HOME;
    const previousXdg = process.env.XDG_CONFIG_HOME;
    process.env.TERSIO_HOME = home;
    process.env.XDG_CONFIG_HOME = path.join(home, 'config');
    try {
      const set = await modes({ combo: 'balanced', caveman: 'ultra' });
      expect(set.text).toContain('Session defaults saved');
      expect(set.text).toContain('caveman=ultra');
      // balanced sets rtk on; the read-back proves the whole profile persisted.
      const read = await modes({});
      expect(read.text).toContain('caveman=ultra');
      expect(read.text).toContain('rtk=on');
      const stored = JSON.parse(await readFile(path.join(home, 'settings.json'), 'utf8')) as { cavemanDefault: string };
      expect(stored.cavemanDefault).toBe('ultra');
    } finally {
      if (previousTersio === undefined) delete process.env.TERSIO_HOME;
      else process.env.TERSIO_HOME = previousTersio;
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousXdg;
    }
  });

  test('a host argument lands in that agent own section, not the shared store', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'tersio-host-modes-'));
    const previousTersio = process.env.TERSIO_HOME;
    const previousXdg = process.env.XDG_CONFIG_HOME;
    process.env.TERSIO_HOME = home;
    process.env.XDG_CONFIG_HOME = path.join(home, 'config');
    try {
      const set = await modes({ rtk: 'on', host: 'pi' });
      expect(set.text).toContain('Session defaults for pi saved');
      const stored = JSON.parse(await readFile(path.join(home, 'settings.json'), 'utf8')) as {
        rtkDefault?: boolean;
        hosts?: Record<string, { rtkDefault?: boolean }>;
      };
      expect(stored.hosts?.pi?.rtkDefault).toBe(true);
      expect(stored.rtkDefault).toBeUndefined();
      const read = await modes({ host: 'pi' });
      expect(read.text).toContain('Current session defaults for pi');
      expect(read.text).toContain('rtk=on');
      const bad = await modes({ host: 'nope' });
      expect(bad.error?.message).toContain('host must be one of');
    } finally {
      if (previousTersio === undefined) delete process.env.TERSIO_HOME;
      else process.env.TERSIO_HOME = previousTersio;
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousXdg;
    }
  });
});
