import { describe, expect, test } from 'vitest';
import http from 'node:http';
import { PassThrough } from 'node:stream';

import { runMcpServer } from '../../cli/mcp.ts';

type Wire = { id?: number | string; result?: unknown; error?: { code: number } };

// The server answers on a real stdout, so each check swaps it for a collector and reads the wire.
async function serve(lines: Array<string | Promise<string>>): Promise<Wire[]> {
  const input = new PassThrough();
  const written: string[] = [];
  const realWrite = process.stdout.write.bind(process.stdout);
  const realExit = process.exit;
  let exited: () => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    exited = resolve;
  });
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    written.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.exit = (() => exited()) as unknown as typeof process.exit;
  try {
    void runMcpServer(input);
    for (const line of lines) input.write(`${await line}\n`);
    input.end();
    await done;
  } finally {
    process.stdout.write = realWrite;
    process.exit = realExit;
  }
  return written.flatMap((chunk) => chunk.trim().split('\n')).map((line) => JSON.parse(line) as Wire);
}

describe('the MCP server lifecycle', () => {
  test('answers a request still running when the client closed stdin', async () => {
    // A tool that awaits the network outlives the stdin close, which is the case an exit must not cut.
    const server = http.createServer((_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ hash: 'slow1', original_content: 'slow answer' }));
      }, 50);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const previous = process.env.TERSIO_TOKENFOLD_PROXY_URL;
    process.env.TERSIO_TOKENFOLD_PROXY_URL = `http://127.0.0.1:${port}/`;
    try {
      const answers = await serve([
        '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
        '{"jsonrpc":"2.0","method":"notifications/initialized"}',
        `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"tersio_tokenfold","arguments":{"action":"retrieve","hash":"slow1"}}}`,
      ]);
      // An exit that does not drain loses the pending answer, which the client then times out on.
      expect(answers.map((answer) => answer.id)).toEqual([1, 2]);
      expect(JSON.stringify(answers[1])).toContain('slow answer');
    } finally {
      if (previous === undefined) delete process.env.TERSIO_TOKENFOLD_PROXY_URL;
      else process.env.TERSIO_TOKENFOLD_PROXY_URL = previous;
      server.close();
    }
  });

  test('a cancel reaches a tool call that still holds the request queue', async () => {
    const { promise: arrived, resolve: requested } = Promise.withResolvers<void>();
    // The proxy never answers, so only the cancel can end the call before the 15 s retrieve timeout.
    const server = http.createServer(() => requested());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const previous = process.env.TERSIO_TOKENFOLD_PROXY_URL;
    process.env.TERSIO_TOKENFOLD_PROXY_URL = `http://127.0.0.1:${port}/`;
    try {
      const answers = await serve([
        '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
        '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"tersio_tokenfold","arguments":{"action":"retrieve","hash":"held1"}}}',
        arrived.then(() => '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":2}}'),
      ]);
      expect(answers.map((answer) => answer.id)).toEqual([1, 2]);
      expect(JSON.stringify(answers[1])).toContain('Tokenfold retrieve failed for held1');
    } finally {
      if (previous === undefined) delete process.env.TERSIO_TOKENFOLD_PROXY_URL;
      else process.env.TERSIO_TOKENFOLD_PROXY_URL = previous;
      server.closeAllConnections();
      server.close();
    }
  }, 5_000);

  test('a cancel for a call still queued behind another one stops it before it starts', async () => {
    const { promise: arrived, resolve: requested } = Promise.withResolvers<void>();
    let reached = 0;
    const server = http.createServer(() => {
      reached += 1;
      requested();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const previous = process.env.TERSIO_TOKENFOLD_PROXY_URL;
    process.env.TERSIO_TOKENFOLD_PROXY_URL = `http://127.0.0.1:${port}/`;
    const call = (id: number, hash: string) =>
      `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"tersio_tokenfold","arguments":{"action":"retrieve","hash":"${hash}"}}}`;
    try {
      const answers = await serve([
        call(1, 'first1'),
        call(2, 'queued2'),
        // Call 1 holds the queue; call 2 is cancelled while it waits, then call 1 is released.
        arrived.then(() => '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":2}}'),
        '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}',
      ]);
      expect(answers.map((answer) => answer.id)).toEqual([1, 2]);
      expect(answers[1]?.error?.code).toBe(-32800);
      expect(reached, 'the cancelled call never reached the proxy').toBe(1);
    } finally {
      if (previous === undefined) delete process.env.TERSIO_TOKENFOLD_PROXY_URL;
      else process.env.TERSIO_TOKENFOLD_PROXY_URL = previous;
      server.closeAllConnections();
      server.close();
    }
  }, 5_000);

  test('ids 1 and "1" are different requests: a cancel names only the one with its type', async () => {
    const reachedProxy: Array<() => void> = [];
    const arrivals = [0, 1].map(() => new Promise<void>((resolve) => reachedProxy.push(resolve)));
    let reached = 0;
    const server = http.createServer(() => {
      reachedProxy[reached]?.();
      reached += 1;
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const previous = process.env.TERSIO_TOKENFOLD_PROXY_URL;
    process.env.TERSIO_TOKENFOLD_PROXY_URL = `http://127.0.0.1:${port}/`;
    const call = (id: string, hash: string) =>
      `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"tersio_tokenfold","arguments":{"action":"retrieve","hash":"${hash}"}}}`;
    try {
      const answers = await serve([
        call('1', 'numeric'),
        call('"1"', 'textual'),
        // The numeric call holds the queue; cancelling 1 must stop it, not the queued "1".
        arrivals[0]!.then(() => '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}'),
        // The text id's call only starts once the numeric one is gone, and only then can its own cancel land.
        arrivals[1]!.then(() => '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":"1"}}'),
      ]);
      expect(answers.map((answer) => answer.id)).toEqual([1, '1']);
      // A running call that is aborted answers with its failed tool result, not a protocol error.
      expect(JSON.stringify(answers[0])).toContain('Tokenfold retrieve failed for numeric');
      expect(JSON.stringify(answers[1])).toContain('Tokenfold retrieve failed for textual');
      expect(reached, 'the queued "1" ran once the numeric call was cancelled').toBe(2);
    } finally {
      if (previous === undefined) delete process.env.TERSIO_TOKENFOLD_PROXY_URL;
      else process.env.TERSIO_TOKENFOLD_PROXY_URL = previous;
      server.closeAllConnections();
      server.close();
    }
  }, 5_000);
});
