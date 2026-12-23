import { EventEmitter } from 'node:events';
import { existsSync, WriteStream } from 'node:fs';
import type * as Https from 'node:https';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { httpsDownload, withResolvers } from '../../extensions/shared/utils.ts';
import { withHome } from '../helpers/env.ts';

const tick = () => {
  const { promise, resolve } = withResolvers();
  setImmediate(resolve);
  return promise;
};
const get = vi.hoisted(() => vi.fn<(url: string, opts: unknown, cb: (res: unknown) => void) => FakeRequest>());

vi.mock('node:https', async (importOriginal) => {
  const orig = await importOriginal<typeof Https>();
  const patched = { ...orig, get };
  return { ...patched, default: { ...patched } };
});

class FakeRequest extends EventEmitter {
  destroy = vi.fn<() => FakeRequest>(() => this);
  setTimeout = vi.fn<(ms: number, cb: () => void) => FakeRequest>(() => this);
}

function startDownload(dest: string) {
  const req = new FakeRequest();
  const res = Object.assign(new PassThrough(), { statusCode: 200, headers: {} });
  get.mockImplementation((_url: string, _opts: unknown, cb: (res: unknown) => void) => {
    cb(res);
    return req;
  });
  const promise = httpsDownload('https://example.test/blob', dest);
  return { promise, req, res };
}

function watchUnhandled() {
  const seen: unknown[] = [];
  const onRejection = (reason: unknown): void => {
    seen.push(reason);
  };
  const onException = (err: Error): void => {
    seen.push(err);
  };
  process.on('unhandledRejection', onRejection);
  process.on('uncaughtException', onException);
  const stop = () => {
    process.off('unhandledRejection', onRejection);
    process.off('uncaughtException', onException);
  };
  return { seen, stop };
}

test('rejects with the response error after 200 and leaves no unhandled error', async () => {
  await withHome(async (home) => {
    const dest = path.join(home, 'out.bin');
    const { promise, req, res } = startDownload(dest);
    const watched = watchUnhandled();
    try {
      const boom = new Error('socket reset');
      res.write('part');
      await vi.waitFor(() => expect(existsSync(dest)).toBe(true));
      res.emit('error', boom);
      await expect(promise).rejects.toBe(boom);
      await tick();
      expect(watched.seen).toEqual([]);
      expect(req.destroy).toHaveBeenCalled();
      expect(existsSync(dest)).toBe(true);
    } finally {
      watched.stop();
    }
  });
});

test('rejects when the response aborts after 200, without unhandled errors', async () => {
  await withHome(async (home) => {
    const dest = path.join(home, 'out.bin');
    const { promise, res } = startDownload(dest);
    const watched = watchUnhandled();
    try {
      res.write('part');
      await vi.waitFor(() => expect(existsSync(dest)).toBe(true));
      res.emit('aborted');
      await expect(promise).rejects.toThrow('Aborted downloading https://example.test/blob');
      await tick();
      expect(watched.seen).toEqual([]);
      expect(existsSync(dest)).toBe(true);
    } finally {
      watched.stop();
    }
  });
});

test('rejects on destination stream error after 200, without unhandled errors', async () => {
  await withHome(async (home) => {
    const dest = path.join(home, 'missing-dir', 'out.bin');
    const { promise, req, res } = startDownload(dest);
    const watched = watchUnhandled();
    try {
      res.write('part');
      await expect(promise).rejects.toThrow(/ENOENT/);
      await tick();
      expect(watched.seen).toEqual([]);
      expect(req.destroy).toHaveBeenCalled();
    } finally {
      watched.stop();
    }
  });
});

test('rejects when closing the destination fails, without unhandled errors', async () => {
  await withHome(async (home) => {
    const dest = path.join(home, 'out.bin');
    const watched = watchUnhandled();
    const closeError = new Error('close failed');
    const closeSpy = vi
      .spyOn(WriteStream.prototype, 'close')
      .mockImplementation((cb?: (err?: NodeJS.ErrnoException | null) => void) => {
        cb?.(closeError);
      });
    try {
      const { promise, res } = startDownload(dest);
      const rejection = expect(promise).rejects.toThrow('close failed');
      res.end('data');
      await rejection;
      await tick();
      expect(watched.seen).toEqual([]);
    } finally {
      closeSpy.mockRestore();
      watched.stop();
    }
  });
});
