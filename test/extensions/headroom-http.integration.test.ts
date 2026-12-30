import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { withResolvers } from '../../extensions/shared/utils.ts';

interface FixtureChild {
  child: ChildProcess;
  closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  output: string;
  error?: Error;
  signalError?: Error;
  stopped?: boolean;
}

function signalGroup(fixture: FixtureChild, signal: NodeJS.Signals): void {
  if (!fixture.child.pid) return;
  try {
    process.kill(-fixture.child.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      fixture.signalError ??= error as Error;
      fixture.child.kill(signal);
    }
  }
}

function capture(child: ChildProcess, outputLimit = Infinity): FixtureChild {
  const { promise: closed, resolve } = withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  const fixture: FixtureChild = { child, closed, output: '' };
  child.once('close', (code, signal) => resolve({ code, signal }));
  child.on('error', (error) => {
    fixture.error ??= error;
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on('data', (chunk: Buffer) => {
      fixture.output += chunk.toString();
      if (fixture.output.length > outputLimit) fixture.output = fixture.output.slice(-outputLimit);
    });
    stream?.on('error', (error) => {
      fixture.error ??= error;
      signalGroup(fixture, 'SIGKILL');
    });
  }
  return fixture;
}

// Real subprocesses need wall-clock watchdogs; fake timers cannot drive their startup or exit.
// Each fixture child owns a process group, so cleanup never searches for other people's processes.
async function stop(fixture: FixtureChild): Promise<void> {
  if (fixture.stopped) return;
  signalGroup(fixture, 'SIGTERM');
  const { promise: deadline, reject } = withResolvers<never>();
  const forceTimer = setTimeout(() => {
    signalGroup(fixture, 'SIGKILL');
    fixture.child.stdout?.destroy();
    fixture.child.stderr?.destroy();
  }, 3_000);
  const deadlineTimer = setTimeout(() => reject(new Error('Fixture process did not close')), 5_000);
  try {
    await Promise.race([fixture.closed, deadline]);
  } finally {
    clearTimeout(forceTimer);
    clearTimeout(deadlineTimer);
    signalGroup(fixture, 'SIGKILL');
  }
  fixture.stopped = true;
  if (fixture.signalError) throw fixture.signalError;
}

async function readOutput(fixture: FixtureChild, name: string, timeoutMs: number): Promise<string> {
  const { promise: deadline, reject } = withResolvers<never>();
  const timer = setTimeout(
    () => reject(new Error(`${name} timed out after ${timeoutMs}ms: ${fixture.output}`)),
    timeoutMs,
  );
  try {
    const { code, signal } = await Promise.race([fixture.closed, deadline]);
    if (fixture.error) throw fixture.error;
    if (code !== 0) throw new Error(`${name} exited ${code ?? signal}: ${fixture.output}`);
    return fixture.output;
  } finally {
    clearTimeout(timer);
    await stop(fixture);
  }
}

function forwardToSocket(
  socket: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  record: (error: Error) => void,
): void {
  let upstream: http.IncomingMessage | undefined;
  const peer = http.request(
    { socketPath: socket, method: req.method, path: req.url, headers: req.headers, agent: false },
    (response) => {
      upstream = response;
      response.on('error', (error) => {
        record(error);
        res.destroy();
      });
      if (res.destroyed) {
        response.resume();
        return;
      }
      res.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(res);
    },
  );
  req.on('error', (error) => {
    record(error);
    peer.destroy();
    res.destroy();
  });
  res.on('error', (error) => {
    record(error);
    req.destroy();
    peer.destroy();
  });
  res.on('close', () => {
    if (!res.writableFinished) {
      // Clients can stop reading a probe or stream; drain instead of aborting the upstream.
      upstream?.unpipe(res);
      upstream?.resume();
    }
  });
  peer.on('error', (error) => {
    record(error);
    req.destroy();
    res.destroy();
  });
  req.pipe(peer);
}

function closeServer(server: http.Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  const { promise, resolve, reject } = withResolvers<void>();
  server.close((error) => (error ? reject(error) : resolve()));
  server.closeAllConnections();
  return promise;
}

test.skipIf(process.platform === 'win32')(
  'captures output written after the child exits',
  async () => {
    const script = `
    const { spawn } = require('node:child_process');
    const late = "const parent = Number(process.argv[1]); const timer = setInterval(() => { if (process.ppid !== parent) { clearInterval(timer); process.stdout.write('late'); } }, 10)";
    const child = spawn(process.execPath, ['-e', late, String(process.pid)], { stdio: ['ignore', 1, 2] });
    child.unref();
    process.stdout.write('early');
  `;
    const fixture = capture(
      spawn(process.execPath, ['-e', script], {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {},
      }),
    );
    await expect(readOutput(fixture, 'Fixture', 5_000)).resolves.toBe('earlylate');
  },
  12_000,
);

for (const stream of ['stdout', 'stderr'] as const) {
  test.skipIf(process.platform === 'win32')(
    `reports ${stream} stream errors and stops the child`,
    async () => {
      const fixture = capture(
        spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000)'], {
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {},
        }),
      );
      try {
        await once(fixture.child, 'spawn');
        fixture.child[stream]!.emit('error', new Error(`Fixture ${stream} error`));
        await expect(readOutput(fixture, 'Fixture', 5_000)).rejects.toThrow(`Fixture ${stream} error`);
      } finally {
        await stop(fixture);
      }
    },
    12_000,
  );
}

test.skipIf(process.platform === 'win32')(
  'drains canceled clients but reports broken upstreams',
  async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-http-forward-'));
    const socket = path.join(home, 'upstream.sock');
    const errors: Error[] = [];
    const reported = withResolvers<Error>();
    const record = (error: Error): void => {
      errors.push(error);
      reported.resolve(error);
    };
    const backend = http.createServer((req, res) => {
      if (req.url !== '/before') res.write('prefix');
    });
    const forwarder = http.createServer((req, res) => forwardToSocket(socket, req, res, record));
    // Real sockets need a wall-clock watchdog.
    const signal = AbortSignal.timeout(5_000);
    let cleanupFailure: unknown;
    try {
      backend.listen(socket);
      await once(backend, 'listening', { signal });
      forwarder.listen(0, '127.0.0.1');
      await once(forwarder, 'listening', { signal });
      const address = forwarder.address();
      if (!address || typeof address === 'string') throw new Error('No forwarder port');

      for (const pathname of ['/before', '/after']) {
        const backendRequest = once(backend, 'request', { signal });
        const forwardedRequest = once(forwarder, 'request', { signal });
        const client = http.get({ host: '127.0.0.1', port: address.port, path: pathname, agent: false });
        const response = pathname === '/after' ? once(client, 'response', { signal }) : undefined;
        const [, source] = (await backendRequest) as [http.IncomingMessage, http.ServerResponse];
        const [, downstream] = (await forwardedRequest) as [http.IncomingMessage, http.ServerResponse];
        const sourceClosed = once(source, 'close', { signal });
        const downstreamClosed = once(downstream, 'close', { signal });
        if (response) {
          const [incoming] = (await response) as [http.IncomingMessage];
          await once(incoming, 'data', { signal });
          incoming.destroy();
        } else {
          const clientError = once(client, 'error', { signal });
          client.destroy();
          await clientError;
        }
        await downstreamClosed;
        source.end('remainder');
        await sourceClosed;
        expect(source.writableFinished).toBe(true);
        expect(errors).toEqual([]);
      }

      const backendRequest = once(backend, 'request', { signal });
      const client = http.get({ host: '127.0.0.1', port: address.port, path: '/broken', agent: false });
      const response = once(client, 'response', { signal });
      const [, source] = (await backendRequest) as [http.IncomingMessage, http.ServerResponse];
      const [incoming] = (await response) as [http.IncomingMessage];
      await once(incoming, 'data', { signal });
      const clientError = once(incoming, 'error', { signal });
      source.destroy();
      const error = await Promise.race([
        reported.promise,
        once(signal, 'abort').then(() => {
          throw new Error('Upstream error was not reported');
        }),
      ]);
      expect(error).toMatchObject({ code: 'ECONNRESET' });
      await clientError;
    } finally {
      const results = await Promise.allSettled([
        Promise.resolve().then(() => closeServer(forwarder)),
        Promise.resolve().then(() => closeServer(backend)),
      ]);
      rmSync(home, { recursive: true, force: true });
      // A throw here would replace the test's own failure, so the reason is held and raised after.
      cleanupFailure = results.find((result) => result.status === 'rejected')?.reason;
    }
    if (cleanupFailure !== undefined) throw cleanupFailure;
  },
  10_000,
);
