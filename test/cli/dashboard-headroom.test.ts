import {chmodSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {afterEach, beforeEach, expect, test, vi} from 'vitest';
import {withHome} from '../helpers/env.ts';
import type {HeadroomRouteCtx} from '../../cli/dashboard-headroom.ts';
import {handleHeadroomRoutes} from '../../cli/dashboard-headroom.ts';
import type * as HeadroomRuntime from '../../extensions/shared/headroom-runtime.ts';
import type * as HeadroomRoutes from '../../extensions/shared/headroom-routes.ts';
import {readHeadroomRoute} from '../../extensions/shared/headroom-routing.ts';

const controls = vi.hoisted(() => ({ offError: null as Error | null }));

vi.mock('../../extensions/shared/headroom-routes.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof HeadroomRoutes>();
  return {
    ...actual,
    routeHostOff: (host: string) => (controls.offError ? Promise.reject(controls.offError) : actual.routeHostOff(host)),
  };
});

// Runtime availability is measured separately from request-local provider routing.
vi.mock('../../extensions/shared/headroom-runtime.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof HeadroomRuntime>()),
  liveHeadroomUpstreams: () => ({ openai: 'http://127.0.0.1:3425/v1' }),
  headroomRuntimeUp: async () => true,
}));

beforeEach(() => {
  for (const name of ['PIG_HOME', 'PIG_CODING_AGENT_DIR', 'PIG_USE_PI_DIRS']) vi.stubEnv(name, undefined);
});
afterEach(() => vi.unstubAllEnvs());

const PROXY = 'http://127.0.0.1:8787/v1';

/** A repo's own config the way Pi writes it: a provider block and a default model that names it. */
function piHome(home: string): void {
  const dir = path.join(home, '.pi', 'agent');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify({
      defaultProvider: 'magpie',
      defaultModel: 'commandcode/deepseek/deepseek-v4.1-flash',
    }),
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'models.json'),
    JSON.stringify(
      {
        providers: { magpie: { api: 'openai-completions', baseUrl: 'http://127.0.0.1:3425/v1' } },
      },
      null,
      2,
    ),
    'utf8',
  );
  headroomManifest(home);
}

/** A headroom binary the test controls, pinned by path so a machine without one behaves the same. */
function pinHeadroom(home: string): () => void {
  const dir = path.join(home, 'bin');
  mkdirSync(dir, { recursive: true });
  const stub = path.join(dir, 'headroom');
  writeFileSync(stub, '#!/bin/sh\nexit 0\n', 'utf8');
  chmodSync(stub, 0o755);
  const previous = process.env.TERSIO_HEADROOM_BIN;
  const previousUrl = process.env.TERSIO_HEADROOM_PROXY_URL;
  process.env.TERSIO_HEADROOM_BIN = stub;
  process.env.TERSIO_HEADROOM_PROXY_URL = 'http://127.0.0.1:8787/';
  return () => {
    if (previous === undefined) delete process.env.TERSIO_HEADROOM_BIN;
    else process.env.TERSIO_HEADROOM_BIN = previous;
    if (previousUrl === undefined) delete process.env.TERSIO_HEADROOM_PROXY_URL;
    else process.env.TERSIO_HEADROOM_PROXY_URL = previousUrl;
  };
}

/** What headroom's own deploy manifest records: the provider it forwards to. */
function headroomManifest(home: string): void {
  const deploy = path.join(home, '.headroom', 'deploy', 'init');
  mkdirSync(deploy, { recursive: true });
  writeFileSync(
    path.join(deploy, 'manifest.json'),
    JSON.stringify({
      port: 8787,
      updated_at: '2026-01-01T00:00:00Z',
      base_env: { OPENAI_TARGET_API_URL: 'http://127.0.0.1:3425/v1' },
    }),
    'utf8',
  );
}

/** Both dsh profiles, so the test can prove the running one is the one written. */
function bothDshProfiles(home: string): void {
  const root = path.join(home, '.dsh');
  mkdirSync(root, { recursive: true });
  headroomManifest(home);
  const block = (indent: string): string => `${indent}magpie:
${indent}  api: openai-completions
${indent}  baseURL: http://127.0.0.1:3425/v1
`;
  writeFileSync(path.join(root, 'settings.yaml'), `llm-pi-ai:\n  providers:\n${block('    ')}`, 'utf8');
  for (const profile of ['desktop', 'web']) {
    mkdirSync(path.join(root, 'profiles', profile), { recursive: true });
    writeFileSync(
      path.join(root, 'profiles', profile, 'cordis.patch.yml'),
      `- id: agent-default-model # magpie
  config:
    provider: magpie
    model: auto/beam-free
- id: llm-pi-ai # magpie
  config:
    providers:
${block('      ')}`,
      'utf8',
    );
  }
}

function collector(): {
  sent: Array<{ code: number; body: Record<string, unknown> }>;
  ctx: HeadroomRouteCtx;
  body: { value: Record<string, unknown> };
} {
  const sent: Array<{ code: number; body: Record<string, unknown> }> = [];
  const body = { value: {} as Record<string, unknown> };
  const ctx: HeadroomRouteCtx = {
    json: (res, code, value) => {
      res.writeHead(code);
      sent.push({ code, body: value as Record<string, unknown> });
    },
    bodyOf: async () => body.value,
    spawnHeadroomInstall: () => false,
    headroomInstallState: () => ({ startedAt: 0, code: null, error: null }),
    ensureRuntime: async () => ({ ok: true, detail: 'started' }),
  };
  return { sent, ctx, body };
}

const fakeMessage = (): http.IncomingMessage => ({}) as http.IncomingMessage;
const fakeResponse = (): http.ServerResponse =>
  ({ writeHead: () => undefined, end: () => undefined }) as unknown as http.ServerResponse;

test('the route endpoint writes a route and takes it back', async () => {
  await withHome(async (home) => {
    const release = pinHeadroom(home);
    try {
      piHome(home);
      const { sent, ctx } = collector();
      const url = (): string => '/api/headroom/route';

      ctx.bodyOf = async () => ({ name: 'pi', on: true });
      expect(
        await handleHeadroomRoutes(Object.assign(fakeMessage(), { url: url(), method: 'POST' }), fakeResponse(), ctx),
      ).toBe(true);
      expect(sent[0]?.body.ok, String(sent[0]?.body.error)).toBe(true);
      expect(readFileSync(path.join(home, '.pi', 'agent', 'models.json'), 'utf8')).toContain(PROXY);

      ctx.bodyOf = async () => ({ name: 'pi', on: false });
      await handleHeadroomRoutes(Object.assign(fakeMessage(), { url: url(), method: 'POST' }), fakeResponse(), ctx);
      expect(sent[1]?.body.ok).toBe(true);
      const restored = readFileSync(path.join(home, '.pi', 'agent', 'models.json'), 'utf8');
      expect(restored).toContain('http://127.0.0.1:3425/v1');
      expect(restored).not.toContain(PROXY);
    } finally {
      release();
    }
  });
});

test('the runtime endpoint passes the routed upstreams', async () => {
  await withHome(async (home) => {
    const release = pinHeadroom(home);
    try {
      piHome(home);
      const { ctx } = collector();
      ctx.bodyOf = async () => ({ name: 'pi', on: true });
      await handleHeadroomRoutes(
        Object.assign(fakeMessage(), { url: '/api/headroom/route', method: 'POST' }),
        fakeResponse(),
        ctx,
      );
      const ensure = vi.fn<HeadroomRouteCtx['ensureRuntime']>(async () => ({ ok: true, detail: 'started' }));
      ctx.ensureRuntime = ensure;
      await handleHeadroomRoutes(
        Object.assign(fakeMessage(), { url: '/api/headroom/runtime', method: 'POST' }),
        fakeResponse(),
        ctx,
      );
      expect(ensure.mock.calls[0]?.[1]).toEqual({ openai: 'http://127.0.0.1:3425/v1' });
    } finally {
      release();
    }
  });
});

test('a route restore error is reported without stopping the shared proxy', async () => {
  await withHome(async (home) => {
    const release = pinHeadroom(home);
    try {
      controls.offError = new Error('read-only config');
      const { sent, ctx } = collector();
      ctx.ensureRuntime = vi.fn<() => Promise<{ ok: boolean; detail: string }>>(async () => ({
        ok: true,
        detail: 'started',
      }));
      ctx.bodyOf = async () => ({ name: 'codex', on: false });
      await handleHeadroomRoutes(
        Object.assign(fakeMessage(), { url: '/api/headroom/route', method: 'POST' }),
        fakeResponse(),
        ctx,
      );
      expect(sent[0]?.body).toMatchObject({
        ok: false,
        error: 'codex: Headroom route could not be restored: read-only config',
      });
      expect(ctx.ensureRuntime).not.toHaveBeenCalled();
    } finally {
      controls.offError = null;
      release();
    }
  });
});

test('an uninspectable OMP profile blocks a conflicting route without starting the proxy', async () => {
  await withHome(async (home) => {
    const release = pinHeadroom(home);
    const previous = process.env.OMP_PROFILE;
    try {
      piHome(home);
      const file = path.join(home, '.pi', 'agent', 'models.json');
      const before = readFileSync(file, 'utf8').replace('127.0.0.1:3425', '127.0.0.1:9999');
      writeFileSync(file, before);
      process.env.OMP_PROFILE = '../invalid';
      const { sent, ctx } = collector();
      ctx.ensureRuntime = vi.fn<() => Promise<{ ok: boolean; detail: string }>>(async () => ({
        ok: true,
        detail: 'started',
      }));
      ctx.bodyOf = async () => ({ name: 'pi', on: true });
      await handleHeadroomRoutes(
        Object.assign(fakeMessage(), { url: '/api/headroom/route', method: 'POST' }),
        fakeResponse(),
        ctx,
      );
      expect(sent[0]?.code).toBe(409);
      expect(sent[0]?.body).toMatchObject({
        ok: false,
        error: expect.stringContaining('Headroom routes could not be inspected: Invalid OMP profile'),
      });
      expect(ctx.ensureRuntime).not.toHaveBeenCalled();
      expect(readFileSync(file, 'utf8')).toBe(before);
    } finally {
      if (previous === undefined) delete process.env.OMP_PROFILE;
      else process.env.OMP_PROFILE = previous;
      release();
    }
  });
});

test('the session bridge is reported only when it answers as Tersio, not from any local listener', async () => {
  await withHome(async (home) => {
    const release = pinHeadroom(home);
    const bridge = createServer((_req, res) => {
      res.setHeader('x-tersio-omp-dashboard', '1');
      res.writeHead(200).end('{}');
    });
    const stranger = createServer((_req, res) => {
      // A real service on the port, answering JSON: identity still comes from the header.
      res.setHeader('content-type', 'application/json');
      res.writeHead(200).end('{"hello":true}');
    });
    const port = async (server: ReturnType<typeof createServer>): Promise<number> => {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      return (server.address() as AddressInfo).port;
    };
    const bridgePort = await port(bridge);
    const strangerPort = await port(stranger);
    const previousPort = process.env.TERSIO_OMP_HEADROOM_DASHBOARD_PORT;
    try {
      piHome(home);
      // The probe reads `/`: the real bridge refuses it with 403 but still sets its identity header.
      process.env.TERSIO_OMP_HEADROOM_DASHBOARD_PORT = String(bridgePort);
      const ours = collector();
      await handleHeadroomRoutes(
        Object.assign(fakeMessage(), { url: '/api/headroom/route', method: 'GET' }),
        fakeResponse(),
        ours.ctx,
      );
      expect(ours.sent[0]?.body.sessionBridgePort).toBe(bridgePort);

      // Same shape, no header: a stranger holding the port is not this session's bridge.
      process.env.TERSIO_OMP_HEADROOM_DASHBOARD_PORT = String(strangerPort);
      const foreign = collector();
      await handleHeadroomRoutes(
        Object.assign(fakeMessage(), { url: '/api/headroom/route', method: 'GET' }),
        fakeResponse(),
        foreign.ctx,
      );
      expect(foreign.sent[0]?.body.sessionBridgePort).toBeNull();
    } finally {
      if (previousPort === undefined) delete process.env.TERSIO_OMP_HEADROOM_DASHBOARD_PORT;
      else process.env.TERSIO_OMP_HEADROOM_DASHBOARD_PORT = previousPort;
      await Promise.all([
        new Promise<void>((resolve) => bridge.close(() => resolve())),
        new Promise<void>((resolve) => stranger.close(() => resolve())),
      ]);
      release();
    }
  });
});

test('the route list is Tersio agents only, and a name outside it is refused', async () => {
  await withHome(async (home) => {
    const release = pinHeadroom(home);
    try {
      piHome(home);
      const { sent, ctx } = collector();
      await handleHeadroomRoutes(
        Object.assign(fakeMessage(), { url: '/api/headroom/route', method: 'GET' }),
        fakeResponse(),
        ctx,
      );
      const targets = sent[0]?.body.targets as Array<{ name: string; routed: boolean }>;
      expect(targets.map((target) => target.name)).toContain('pi');
      expect(targets.find((target) => target.name === 'pi')?.routed).toBe(false);

      // Not claude: that is a real host now, so the test names one that never will be.
      ctx.bodyOf = async () => ({ name: 'nonsense', on: true });
      await handleHeadroomRoutes(
        Object.assign(fakeMessage(), { url: '/api/headroom/route', method: 'POST' }),
        fakeResponse(),
        ctx,
      );
      expect(sent[1]?.code).toBe(400);
    } finally {
      release();
    }
  });
});

test('dsh routes the running profile, not the other one', async () => {
  const previous = process.env.DSH_PROFILE;
  // The harness names its own profile; a machine running `dsh web` must write web, not desktop.
  process.env.DSH_PROFILE = 'web';
  try {
    await withHome(async (home) => {
      const release = pinHeadroom(home);
      try {
        bothDshProfiles(home);
        const { sent, ctx } = collector();
        ctx.bodyOf = async () => ({ name: 'dsh', on: true });
        await handleHeadroomRoutes(
          Object.assign(fakeMessage(), { url: '/api/headroom/route', method: 'POST' }),
          fakeResponse(),
          ctx,
        );
        expect(sent[0]?.body.ok, String(sent[0]?.body.error)).toBe(true);
        const web = readFileSync(path.join(home, '.dsh', 'profiles', 'web', 'cordis.patch.yml'), 'utf8');
        const desktop = readFileSync(path.join(home, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8');
        expect(web).toContain(PROXY);
        expect(desktop).toContain('http://127.0.0.1:3425/v1');
      } finally {
        release();
      }
    });
  } finally {
    if (previous === undefined) delete process.env.DSH_PROFILE;
    else process.env.DSH_PROFILE = previous;
  }
});

/** A V1 OpenCode config: the provider map is singular and the endpoint sits under its options. */
function opencodeHome(home: string): void {
  const dir = path.join(home, '.config', 'opencode');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'opencode.json'),
    JSON.stringify(
      {
        model: 'magpie/deepseek-v4.1',
        provider: { magpie: { options: { baseURL: 'http://127.0.0.1:3425/v1' } } },
      },
      null,
      2,
    ),
    'utf8',
  );
  headroomManifest(home);
}

/** A V2 config in the format its docs use: `.jsonc`, `providers`, `settings.baseURL`, and comments. */
function opencodeV2Home(home: string): string {
  const dir = path.join(home, '.config', 'opencode');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'opencode.jsonc');
  writeFileSync(
    file,
    `{
  // the gateway this machine runs
  "model": "magpie/deepseek-v4.1",
  "providers": {
    "magpie": {
      "settings": {
        "baseURL": "http://127.0.0.1:3425/v1" // points at magpie
      }
    }
  }
}
`,
    'utf8',
  );
  headroomManifest(home);
  return file;
}

/** omp keeps its provider blocks in a YAML file and the default role in another. */
function ompHome(home: string): void {
  const dir = path.join(home, '.omp', 'agent');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'models.yml'),
    `providers:
  magpie:
    api: openai-completions
    baseUrl: http://127.0.0.1:3425/v1
    models:
    - id: commandcode/deepseek/deepseek-v4.1-flash
`,
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'config.yml'),
    `modelRoles:
  default: commandcode/deepseek/deepseek-v4.1-flash:high
`,
    'utf8',
  );
}

test('opencode gets our own route, and our own restore', async () => {
  await withHome(async (home) => {
    const release = pinHeadroom(home);
    try {
      opencodeHome(home);
      const file = path.join(home, '.config', 'opencode', 'opencode.json');
      const { sent, ctx } = collector();
      ctx.bodyOf = async () => ({ name: 'opencode', on: true });
      await handleHeadroomRoutes(
        Object.assign(fakeMessage(), { url: '/api/headroom/route', method: 'POST' }),
        fakeResponse(),
        ctx,
      );
      expect(sent[0]?.body.ok, String(sent[0]?.body.error)).toBe(true);
      expect(readFileSync(file, 'utf8')).toContain(PROXY);

      ctx.bodyOf = async () => ({ name: 'opencode', on: false });
      await handleHeadroomRoutes(
        Object.assign(fakeMessage(), { url: '/api/headroom/route', method: 'POST' }),
        fakeResponse(),
        ctx,
      );
      expect(sent[1]?.body.ok, String(sent[1]?.body.error)).toBe(true);
      const restored = readFileSync(file, 'utf8');
      expect(restored).toContain('http://127.0.0.1:3425/v1');
      expect(restored).not.toContain(PROXY);
    } finally {
      release();
    }
  });
});

test.each([false, true])(
  'OMP refuses activation before starting the shared proxy (existing route: %s)',
  async (routed) => {
    await withHome(async (home) => {
      const release = pinHeadroom(home);
      try {
        ompHome(home);
        const file = path.join(home, '.omp', 'agent', 'models.yml');
        if (routed) {
          writeFileSync(file, readFileSync(file, 'utf8').replace('127.0.0.1:3425', '127.0.0.1:8787'));
          writeFileSync(
            path.join(home, '.omp', 'agent', 'config.yml'),
            'modelRoles:\n  default: magpie/commandcode/deepseek/deepseek-v4.1-flash\n',
          );
          expect(readHeadroomRoute('omp').routed).toBe(true);
        }
        const before = readFileSync(file, 'utf8');
        const { sent, ctx } = collector();
        ctx.ensureRuntime = vi.fn<() => Promise<{ ok: boolean; detail: string }>>(async () => ({
          ok: true,
          detail: 'started',
        }));
        ctx.bodyOf = async () => ({ name: 'omp', on: true });
        await handleHeadroomRoutes(
          Object.assign(fakeMessage(), { url: '/api/headroom/route', method: 'POST' }),
          fakeResponse(),
          ctx,
        );
        expect(sent[0]?.body).toMatchObject({
          ok: false,
          error: expect.stringContaining('Headroom is disabled for OMP'),
        });
        expect(ctx.ensureRuntime).not.toHaveBeenCalled();
        expect(readFileSync(file, 'utf8')).toBe(before);
      } finally {
        release();
      }
    });
  },
);

test('OMP route can be restored without an installed Headroom binary', async () => {
  await withHome(async (home) => {
    ompHome(home);
    const file = path.join(home, '.omp', 'agent', 'models.yml');
    writeFileSync(
      file,
      readFileSync(file, 'utf8').replace(
        '    baseUrl: http://127.0.0.1:3425/v1',
        '    # tersio-headroom-upstream: http://127.0.0.1:3425/v1\n    baseUrl: http://127.0.0.1:8787/v1',
      ),
    );
    vi.stubEnv('TERSIO_HEADROOM_BIN', path.join(home, 'missing-headroom'));
    const { sent, ctx } = collector();
    ctx.bodyOf = async () => ({ name: 'omp', on: false });
    await handleHeadroomRoutes(
      Object.assign(fakeMessage(), { url: '/api/headroom/route', method: 'POST' }),
      fakeResponse(),
      ctx,
    );
    expect(sent[0]?.body.ok, String(sent[0]?.body.error)).toBe(true);
    expect(readFileSync(file, 'utf8')).toContain('baseUrl: http://127.0.0.1:3425/v1');
  });
});

test('an OpenCode V2 .jsonc is routed in place, comments and all', async () => {
  await withHome(async (home) => {
    const release = pinHeadroom(home);
    try {
      const file = opencodeV2Home(home);
      const { sent, ctx } = collector();
      ctx.bodyOf = async () => ({ name: 'opencode', on: true });
      await handleHeadroomRoutes(
        Object.assign(fakeMessage(), { url: '/api/headroom/route', method: 'POST' }),
        fakeResponse(),
        ctx,
      );
      expect(sent[0]?.body.ok, String(sent[0]?.body.error)).toBe(true);
      const routed = readFileSync(file, 'utf8');
      expect(routed).toContain(PROXY);
      expect(routed).toContain('// the gateway this machine runs');
      expect(routed).toContain('// points at magpie');

      ctx.bodyOf = async () => ({ name: 'opencode', on: false });
      await handleHeadroomRoutes(
        Object.assign(fakeMessage(), { url: '/api/headroom/route', method: 'POST' }),
        fakeResponse(),
        ctx,
      );
      expect(sent[1]?.body.ok, String(sent[1]?.body.error)).toBe(true);
      const restored = readFileSync(file, 'utf8');
      expect(restored).toContain('http://127.0.0.1:3425/v1');
      expect(restored).toContain('// the gateway this machine runs');
      expect(restored).not.toContain(PROXY);
    } finally {
      release();
    }
  });
});

test('an OpenCode V1 config with the endpoint named api is routed too', async () => {
  await withHome(async (home) => {
    const release = pinHeadroom(home);
    try {
      headroomManifest(home);
      const dir = path.join(home, '.config', 'opencode');
      mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'opencode.json');
      writeFileSync(
        file,
        JSON.stringify(
          {
            model: 'magpie/deepseek-v4.1',
            provider: { magpie: { api: 'http://127.0.0.1:3425/v1' } },
          },
          null,
          2,
        ),
        'utf8',
      );
      const { sent, ctx } = collector();
      ctx.bodyOf = async () => ({ name: 'opencode', on: true });
      await handleHeadroomRoutes(
        Object.assign(fakeMessage(), { url: '/api/headroom/route', method: 'POST' }),
        fakeResponse(),
        ctx,
      );
      expect(sent[0]?.body.ok, String(sent[0]?.body.error)).toBe(true);
      expect(readFileSync(file, 'utf8')).toContain(PROXY);

      ctx.bodyOf = async () => ({ name: 'opencode', on: false });
      await handleHeadroomRoutes(
        Object.assign(fakeMessage(), { url: '/api/headroom/route', method: 'POST' }),
        fakeResponse(),
        ctx,
      );
      expect(readFileSync(file, 'utf8')).toContain('http://127.0.0.1:3425/v1');
    } finally {
      release();
    }
  });
});

test('an OpenCode config with no readable endpoint is refused, not flattened', async () => {
  await withHome(async (home) => {
    const release = pinHeadroom(home);
    try {
      const dir = path.join(home, '.config', 'opencode');
      mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'opencode.jsonc');
      const body = `{\n  // no model, so no provider to route\n  "theme": "dark"\n}\n`;
      writeFileSync(file, body, 'utf8');
      const { sent, ctx } = collector();
      ctx.bodyOf = async () => ({ name: 'opencode', on: true });
      await handleHeadroomRoutes(
        Object.assign(fakeMessage(), { url: '/api/headroom/route', method: 'POST' }),
        fakeResponse(),
        ctx,
      );
      expect(sent[0]?.body.ok).toBe(false);
      // The file is untouched: a refusal never rewrites what it cannot undo.
      expect(readFileSync(file, 'utf8')).toBe(body);
    } finally {
      release();
    }
  });
});

test('turning off OMP leaves the shared proxy alone while profiles are restored', async () => {
  const previous = process.env.OMP_PROFILE;
  delete process.env.OMP_PROFILE;
  try {
    await withHome(async (home) => {
      const release = pinHeadroom(home);
      try {
        ompHome(home);
        const mainFile = path.join(home, '.omp', 'agent', 'models.yml');
        writeFileSync(
          mainFile,
          readFileSync(mainFile, 'utf8').replace(
            '    baseUrl: http://127.0.0.1:3425/v1',
            '    # tersio-headroom-upstream: http://127.0.0.1:3425/v1\n    baseUrl: http://127.0.0.1:8787/v1',
          ),
        );
        const work = path.join(home, '.omp', 'profiles', 'work', 'agent');
        mkdirSync(work, { recursive: true });
        const workFile = path.join(work, 'models.yml');
        const workModels = `providers:
  magpie:
    api: openai-completions
    # tersio-headroom-upstream: http://127.0.0.1:3425/v1
    baseUrl: http://127.0.0.1:8787/v1
`;
        writeFileSync(workFile, workModels);
        const { sent, ctx } = collector();
        const req = Object.assign(fakeMessage(), { url: '/api/headroom/route', method: 'POST' });
        ctx.bodyOf = async () => ({ name: 'omp', on: false });
        await handleHeadroomRoutes(req, fakeResponse(), ctx);
        expect(sent.at(-1)?.body.ok).toBe(true);
        expect(sent.at(-1)?.body.detail).toContain('the shared proxy was not stopped');
        expect(readFileSync(workFile, 'utf8')).toBe(workModels);

        process.env.OMP_PROFILE = 'work';
        await handleHeadroomRoutes(req, fakeResponse(), ctx);
        expect(sent.at(-1)?.body.ok).toBe(true);
        expect(sent.at(-1)?.body.detail).toContain('the shared proxy was not stopped');
        expect(readFileSync(workFile, 'utf8')).toContain('baseUrl: http://127.0.0.1:3425/v1');
      } finally {
        release();
      }
    });
  } finally {
    if (previous === undefined) delete process.env.OMP_PROFILE;
    else process.env.OMP_PROFILE = previous;
  }
});
