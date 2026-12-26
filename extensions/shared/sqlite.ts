// One place that runs SQL: Bun or Node 22.5+ in process, the `sqlite3` binary as the fallback, and rows in its CLI shape for every caller. The write path leaves the journal mode alone (see docs/ERRORS.md).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

/** A read this large used to vanish behind a 1MB cap, which cleared on one busy session_message table. */
const SQLITE_READ_BUFFER = 50 * 1024 * 1024;

const TIMEOUT = 30_000;
const requireOptional = createRequire(import.meta.url);

interface ReadHandle {
  read(sql: string): unknown[][];
  close(): void;
}

interface Engine {
  kind: 'bun' | 'node';
  read(db: string, sql: string): unknown[][];
  openRead(db: string): ReadHandle;
  /** `sql` inside one BEGIN IMMEDIATE transaction; throws, committing nothing, on any failure. */
  write(db: string, sql: string): void;
  exec(db: string, sql: string): void;
}

interface BunDatabase {
  query(sql: string): { values(): unknown[][] };
  prepare(sql: string): { run(): unknown };
  exec(sql: string): void;
  readonly inTransaction: boolean;
  close(): void;
}

interface NodeStatement {
  all(): unknown[][];
  setReturnArrays?(on: boolean): unknown;
}

interface NodeDatabase {
  prepare(sql: string): NodeStatement;
  exec(sql: string): void;
  close(): void;
}

let cached: Engine | null | undefined;
let cachedFor: string | undefined;

/** Bun's SQLite, or Node's when this build carries one. Null when neither runtime has an engine. */
function engine(): Engine | null {
  const asked = process.env.TERSIO_SQLITE ?? '';
  if (cached !== undefined && cachedFor === asked) return cached;
  cachedFor = asked;
  cached = null;
  if (asked === 'cli') return cached;
  try {
    const { Database } = requireOptional('bun:sqlite') as {
      Database: new (db: string, opts?: { readonly?: boolean }) => BunDatabase;
    };
    cached = {
      kind: 'bun',
      read: (db, sql) => {
        const d = new Database(db, { readonly: true });
        try {
          return d.query(sql).values();
        } finally {
          d.close();
        }
      },
      openRead: (db) => {
        const d = new Database(db, { readonly: true });
        return { read: (sql) => d.query(sql).values(), close: () => d.close() };
      },
      write: (db, sql) => {
        const d = new Database(db);
        try {
          d.exec(WRITE_SETUP);
          // Database.exec skips a statement still busy at the timeout and runs the rest; a prepared BEGIN throws instead.
          d.prepare('BEGIN IMMEDIATE').run();
          try {
            d.exec(sql);
            d.prepare('COMMIT').run();
          } catch (error) {
            if (d.inTransaction) d.exec('ROLLBACK');
            throw error;
          }
        } finally {
          d.close();
        }
      },
      exec: (db, sql) => {
        const d = new Database(db);
        try {
          d.exec(sql);
        } finally {
          d.close();
        }
      },
    };
    return cached;
  } catch {
    /* not Bun, or no SQLite in this build */
  }
  try {
    const { DatabaseSync } = requireOptional('node:sqlite') as {
      DatabaseSync: new (db: string, opts?: { readOnly?: boolean }) => NodeDatabase;
    };
    // Rows arrive keyed by column name unless the statement returns arrays: a duplicate name collapses its key and shifts every later cell, so a Node that cannot return arrays is no engine.
    const probe = new DatabaseSync(':memory:');
    try {
      if (typeof probe.prepare('SELECT 1').setReturnArrays !== 'function') throw new Error('no positional rows');
    } finally {
      probe.close();
    }
    cached = {
      kind: 'node',
      read: (db, sql) => {
        const d = new DatabaseSync(db, { readOnly: true });
        try {
          const st = d.prepare(sql);
          st.setReturnArrays?.(true);
          return st.all();
        } finally {
          d.close();
        }
      },
      openRead: (db) => {
        const d = new DatabaseSync(db, { readOnly: true });
        return {
          read: (sql) => {
            const st = d.prepare(sql);
            st.setReturnArrays?.(true);
            return st.all();
          },
          close: () => d.close(),
        };
      },
      write: (db, sql) => {
        const d = new DatabaseSync(db);
        try {
          // A failed statement leaves the transaction open, and close() rolls it back.
          // The newline keeps a script ending in a `--` comment from swallowing the COMMIT.
          d.exec(`${WRITE_SETUP}BEGIN IMMEDIATE;${sql}\n;COMMIT;`);
        } finally {
          d.close();
        }
      },
      exec: (db, sql) => {
        const d = new DatabaseSync(db);
        try {
          d.exec(sql);
        } finally {
          d.close();
        }
      },
    };
    return cached;
  } catch {
    /* Node older than 22.5, or one built without SQLite or positional rows */
  }
  return cached;
}

/** The `sqlite3` binary, resolved once from PATH so a missing one costs one scan, not one spawn per call. */
let binary: string | null | undefined;
function findBinary(): string | null {
  if (binary !== undefined) return binary;
  binary = null;
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const name of process.platform === 'win32' ? ['sqlite3.exe', 'sqlite3'] : ['sqlite3']) {
      const at = path.join(dir, name);
      try {
        fs.accessSync(at, fs.constants.X_OK);
        binary = at;
        return binary;
      } catch {
        /* not here */
      }
    }
  }
  return binary;
}

/** `bun`, `node`, `cli`, or null when this host has no way to read SQLite at all. */
export function sqliteEngine(): 'bun' | 'node' | 'cli' | null {
  return engine()?.kind ?? (findBinary() === null ? null : 'cli');
}

/** Whether any path can run SQL: what the tests guard their skips on. */
export function sqliteAvailable(): boolean {
  return sqliteEngine() !== null;
}

/** Rows as the CLI prints them, so a caller cannot tell which engine answered. */
function toTsv(rows: unknown[][]): string {
  if (rows.length === 0) return '';
  return `${rows.map((row) => row.map((cell) => (cell === null || cell === undefined ? '' : String(cell))).join('\t')).join('\n')}\n`;
}

function cliRead(db: string, sql: string): string {
  const opts = {
    encoding: 'utf8' as const,
    timeout: TIMEOUT,
    stdio: ['pipe', 'pipe', 'ignore'] as ['pipe', 'pipe', 'ignore'],
    maxBuffer: SQLITE_READ_BUFFER,
    input: sql,
  };
  try {
    return execFileSync('sqlite3', ['-separator', '\t', '-readonly', db], opts);
  } catch {
    /* the side files may be gone; try the next rung */
  }
  if (!fs.existsSync(`${db}-wal`)) {
    try {
      return execFileSync('sqlite3', ['-separator', '\t', `file:${db}?immutable=1`], opts);
    } catch {
      /* fall through to the copy */
    }
  }
  // A live database cannot be read without its write-ahead log, so copy the set and read the copy.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tersio-sqlite-'));
  const target = path.join(dir, path.basename(db));
  try {
    fs.copyFileSync(db, target);
    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(`${db}${suffix}`)) fs.copyFileSync(`${db}${suffix}`, `${target}${suffix}`);
    }
    return execFileSync('sqlite3', ['-separator', '\t', '-readonly', target], opts);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Read through the in-process engine, retrying on a private copy when the file will not open. */
function engineRead(e: Engine, db: string, sql: string): unknown[][] {
  try {
    return e.read(db, sql);
  } catch {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tersio-sqlite-'));
    const target = path.join(dir, path.basename(db));
    try {
      fs.copyFileSync(db, target);
      for (const suffix of ['-wal', '-shm']) {
        if (fs.existsSync(`${db}${suffix}`)) fs.copyFileSync(`${db}${suffix}`, `${target}${suffix}`);
      }
      return e.read(target, sql);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

/** Run a read and return the tab-separated rows. Throws when the file is missing, as the callers expect. */
export function sqliteRead(db: string, sql: string): string {
  if (!fs.existsSync(db)) throw new Error(`missing database: ${db}`);
  const e = engine();
  if (e !== null) {
    try {
      return toTsv(engineRead(e, db, sql));
    } catch {
      /* the engine may lack a feature the CLI has; the CLI gets the last word */
    }
  }
  return cliRead(db, sql);
}

export interface SqliteReadSession {
  read(sql: string): string;
  close(): void;
}

/**
 * One read connection for a batch of queries, so a page pays one open instead of one per query.
 * Falls back to the single-query path when the engine cannot hold the file open.
 */
export function sqliteReadSession(db: string): SqliteReadSession {
  if (!fs.existsSync(db)) throw new Error(`missing database: ${db}`);
  const e = engine();
  if (e !== null) {
    let handle: ReadHandle | null = null;
    try {
      handle = e.openRead(db);
      handle.read('SELECT 1');
      const open = handle;
      return { read: (sql) => toTsv(open.read(sql)), close: () => open.close() };
    } catch {
      try {
        handle?.close();
      } catch {
        /* already closed */
      }
    }
  }
  return { read: (sql) => sqliteRead(db, sql), close: () => {} };
}

/** A write waits for the WAL lock instead of failing, and pays one fsync per checkpoint rather than one per commit. */
const WRITE_SETUP = 'PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL; ';

/**
 * Run a script in one BEGIN IMMEDIATE transaction, creating the file if needed. Throws and commits nothing when a
 * statement fails or the write lock stays busy past the timeout, so a caller never embeds its own BEGIN or COMMIT.
 */
export function sqliteExec(db: string, sql: string): void {
  const e = engine();
  if (e !== null) {
    e.write(db, sql);
    return;
  }
  execFileSync('sqlite3', ['-bail', db, `${WRITE_SETUP}BEGIN IMMEDIATE;${sql}\n;COMMIT;`], {
    stdio: ['ignore', 'ignore', 'ignore'],
    timeout: TIMEOUT,
  });
}

/** For what SQLite refuses inside a transaction: VACUUM, VACUUM INTO, journal_mode, wal_checkpoint. */
export function sqliteExecNoTransaction(db: string, sql: string): void {
  const script = `${WRITE_SETUP}${sql}`;
  const e = engine();
  if (e !== null) {
    e.exec(db, script);
    return;
  }
  execFileSync('sqlite3', ['-bail', db, script], { stdio: ['ignore', 'ignore', 'ignore'], timeout: TIMEOUT });
}
