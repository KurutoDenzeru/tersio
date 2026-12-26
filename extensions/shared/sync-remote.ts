// The four remote homes a sealed backup can live in: one interface, four wire formats.
import { createHash, createHmac } from 'node:crypto';

const SYNC_MODES = ['webdav', 's3', 'github', 'azure'] as const;
export type SyncMode = (typeof SYNC_MODES)[number];

export function isSyncMode(value: unknown): value is SyncMode {
  return typeof value === 'string' && (SYNC_MODES as readonly string[]).includes(value);
}

export interface WebDavConfig {
  address: string;
  user: string;
  password: string;
}
export interface S3Config {
  endpoint: string;
  bucket: string;
  prefix: string;
  region: string;
  accessKey: string;
  secret: string;
  sessionToken: string;
  pathStyle: boolean;
}
export interface GithubConfig {
  repository: string;
  branch: string;
  folder: string;
  token: string;
}
export interface AzureConfig {
  account: string;
  container: string;
  prefix: string;
  sas: string;
}

export interface SyncConfig {
  mode: SyncMode;
  webdav: WebDavConfig;
  s3: S3Config;
  github: GithubConfig;
  azure: AzureConfig;
}

export interface RemoteEntry {
  name: string;
  bytes: number;
  mtime: number;
}

export interface Remote {
  /** Sealed files this account already holds, newest first. */
  list(): Promise<RemoteEntry[]>;
  put(name: string, body: Buffer): Promise<void>;
  get(name: string): Promise<Buffer>;
  /** Delete one file; used by the write probe and by pruning. A missing file is not an error. */
  remove(name: string): Promise<void>;
}

const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.tsb$/;

/** A safe backup basename: no slashes, no traversal, and one `.tsb` suffix. */
export function isRemoteBackupName(name: string): boolean {
  return REMOTE_NAME.test(name);
}

/** Transient answers worth one more try; a 403 or a 404 is not. */
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const ATTEMPTS = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** fetch with two retries on a transient status or a network error, honouring Retry-After when sent. */
async function request(url: URL | string, init: RequestInit, timeoutMs = 30_000): Promise<Response> {
  let last: unknown;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    try {
      const answer = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (!RETRY_STATUS.has(answer.status) || attempt === ATTEMPTS - 1) return answer;
      const after = Number(answer.headers.get('retry-after'));
      await sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 5000) : 300 * 2 ** attempt);
    } catch (error) {
      last = error;
      if (attempt === ATTEMPTS - 1) throw error;
      await sleep(300 * 2 ** attempt);
    }
  }
  throw last instanceof Error ? last : new Error('the request failed');
}

/** Every remote keeps Tersio's own folder, so a shared bucket or repository is never touched outside it. */
const FOLDER = 'tersio';
export const REMOTE_EXT = '.tsb';

function fail(what: string, status: number, body: string): Error {
  const detail = body.replace(/\s+/g, ' ').slice(0, 200).trim();
  return new Error(`${what} failed: HTTP ${status}${detail ? ` — ${detail}` : ''}`);
}

function newestFirst(a: RemoteEntry, b: RemoteEntry): number {
  return b.mtime - a.mtime;
}

function decodeXml(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos);/g, (_match, entity: string) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    return "'";
  });
}

function azurePath(value: string): string {
  return value
    .split('/')
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join('/');
}

/** Accept a raw SAS token, a leading `?`, or a full container SAS URL. */
export function normalizeAzureSas(raw: string): string {
  const text = raw.trim();
  if (/^https?:\/\//i.test(text)) {
    try {
      return new URL(text).search.replace(/^\?/, '');
    } catch {
      /* fall through to the raw token */
    }
  }
  return text.replace(/^\?/, '');
}

function webdav(config: WebDavConfig): Remote {
  const base = config.address.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) throw new Error('WebDAV needs an http(s) address');
  const dir = `${base}/${FOLDER}/`;
  const auth = `Basic ${Buffer.from(`${config.user}:${config.password}`).toString('base64')}`;
  const call = (
    method: string,
    url: string,
    body?: BodyInit,
    headers: Record<string, string> = {},
    timeoutMs = 30_000,
  ) =>
    request(
      url,
      {
        method,
        body,
        headers: { authorization: auth, ...headers },
      },
      timeoutMs,
    );

  /** Some boxes accept a PUT into an existing folder but not the folder itself, so every parent is tried. */
  const ensureParents = async (): Promise<void> => {
    const parsed = new URL(base);
    const origin = `${parsed.protocol}//${parsed.host}`;
    let walked = '';
    for (const segment of parsed.pathname.split('/').filter(Boolean)) {
      walked += `/${encodeURIComponent(segment)}`;
      await call('MKCOL', `${origin}${walked}`).catch(() => undefined);
    }
    await call('MKCOL', dir).catch(() => undefined);
  };

  return {
    async list() {
      const answer = await call(
        'PROPFIND',
        dir,
        '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>',
        {
          depth: '1',
          'content-type': 'application/xml',
        },
      );
      if (answer.status === 404) return [];
      if (!answer.ok) throw fail('WebDAV listing', answer.status, await answer.text());
      const xml = await answer.text();
      const entries: RemoteEntry[] = [];
      // One <d:response> per child; href carries the name, the other two props its facts.
      for (const block of xml.split(/<\/[^>]*response>/)) {
        const href = block.match(/<[^>]*href>([^<]+)</)?.[1];
        if (!href) continue;
        const name = decodeURIComponent(href.split('/').filter(Boolean).at(-1) ?? '');
        if (!isRemoteBackupName(name)) continue;
        const bytes = Number(block.match(/<[^>]*getcontentlength>(\d+)</)?.[1] ?? 0);
        const when = block.match(/<[^>]*getlastmodified>([^<]+)</)?.[1];
        entries.push({ name, bytes, mtime: when ? Date.parse(when) : 0 });
      }
      return entries.toSorted(newestFirst);
    },
    async put(name, body) {
      // A folder that already exists answers 405; anything else is reported by the PUT below.
      await ensureParents();
      const answer = await call(
        'PUT',
        `${dir}${name}`,
        body as unknown as BodyInit,
        { 'content-type': 'application/octet-stream' },
        120_000,
      );
      if (!answer.ok) throw fail('WebDAV upload', answer.status, await answer.text());
    },
    async get(name) {
      const answer = await call('GET', `${dir}${name}`, undefined, {}, 120_000);
      if (!answer.ok) throw fail('WebDAV download', answer.status, await answer.text());
      return Buffer.from(await answer.arrayBuffer());
    },
    async remove(name) {
      const answer = await call('DELETE', `${dir}${name}`);
      if (!answer.ok && answer.status !== 404) throw fail('WebDAV delete', answer.status, await answer.text());
    },
  };
}

function sha256Hex(body: Buffer | string): string {
  return createHash('sha256').update(body).digest('hex');
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

/** A URL path segment as its raw text; a malformed escape (a literal `%` the URL left alone) stays as typed. */
function decodeSegment(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** Each path segment is decoded from the URL's own encoding, then encoded once the S3 way, so the slashes stay and spaces stay %20. */
function canonicalPath(pathname: string): string {
  return pathname
    .split('/')
    .map((part) =>
      encodeURIComponent(decodeSegment(part)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`),
    )
    .join('/');
}

/**
 * SigV4 for one S3 request: the same algorithm every S3-compatible host accepts.
 * Exported so the AWS documentation example can pin it.
 */
export function sigV4(
  method: string,
  url: URL,
  body: Buffer,
  config: Pick<S3Config, 'region' | 'accessKey' | 'secret'> & { sessionToken?: string },
  extraHeaders: Record<string, string> = {},
  at: Date = new Date(),
): Record<string, string> {
  const now = at;
  const amzDate = `${now.toISOString().replace(/[:-]|\.\d{3}/g, '')}`;
  const day = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(body);
  const headers: Record<string, string> = {
    ...extraHeaders,
    host: url.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (config.sessionToken) headers['x-amz-security-token'] = config.sessionToken;
  const signed = Object.keys(headers).toSorted();
  const canonicalHeaders = signed.map((name) => `${name}:${headers[name]}\n`).join('');
  const canonicalQuery = [...url.searchParams.entries()]
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
    .join('&');
  const canonicalRequest = [
    method,
    canonicalPath(url.pathname),
    canonicalQuery,
    canonicalHeaders,
    signed.join(';'),
    payloadHash,
  ].join('\n');
  const scope = `${day}/${config.region || 'us-east-1'}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${config.secret}`, day), config.region || 'us-east-1'), 's3'),
    'aws4_request',
  );
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${config.accessKey}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${signature}`,
  };
}

const authorize = (
  method: string,
  url: URL,
  body: Buffer,
  config: S3Config,
  extraHeaders: Record<string, string>,
): Record<string, string> => sigV4(method, url, body, config, extraHeaders);

function s3(config: S3Config): Remote {
  if (!config.bucket.trim()) throw new Error('S3 needs a bucket');
  if (!config.accessKey.trim() || !config.secret.trim()) throw new Error('S3 needs an access key and a secret');
  const endpoint = new URL(config.endpoint.trim() || 'https://s3.amazonaws.com');
  const prefix = `${config.prefix.trim().replace(/^\/+|\/+$/g, '') ? `${config.prefix.trim().replace(/^\/+|\/+$/g, '')}/` : ''}${FOLDER}/`;
  // An endpoint may carry its own base path (a gateway, MinIO behind a proxy); keep it instead of replacing the path.
  const basePath = endpoint.pathname.replace(/\/+$/, '');
  /** The bucket itself when `key` is null (ListObjectsV2 is a bucket call), else one object under the prefix. */
  const target = (key: string | null, query = ''): URL => {
    const url = new URL(endpoint.href);
    url.host = config.pathStyle ? endpoint.host : `${config.bucket}.${endpoint.host}`;
    const bucketPath = `${basePath}${config.pathStyle ? `/${config.bucket}` : ''}`;
    url.pathname = (key === null ? bucketPath || '/' : `${bucketPath}/${prefix}${key}`).replace(/\/{2,}/g, '/');
    url.search = query;
    return url;
  };

  return {
    async list() {
      const entries: RemoteEntry[] = [];
      let token: string | undefined;
      // ListObjectsV2 answers one page of 1000 keys; a long-lived bucket needs the continuation loop.
      for (let page = 0; page < 10; page += 1) {
        const query = `list-type=2&prefix=${encodeURIComponent(prefix)}${token ? `&continuation-token=${encodeURIComponent(token)}` : ''}`;
        const url = target(null, query);
        const answer = await request(url, { headers: authorize('GET', url, Buffer.alloc(0), config, {}) });
        if (!answer.ok) throw fail('S3 listing', answer.status, await answer.text());
        const xml = await answer.text();
        for (const block of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const key = block[1].match(/<Key>([^<]+)<\/Key>/)?.[1] ?? '';
          const name = key.split('/').filter(Boolean).at(-1) ?? '';
          if (!isRemoteBackupName(name)) continue;
          entries.push({
            name,
            bytes: Number(block[1].match(/<Size>(\d+)<\/Size>/)?.[1] ?? 0),
            mtime: Date.parse(block[1].match(/<LastModified>([^<]+)<\/LastModified>/)?.[1] ?? '') || 0,
          });
        }
        token = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/)?.[1];
        if (!token) break;
      }
      return entries.toSorted(newestFirst);
    },
    async put(name, body) {
      const url = target(name);
      const answer = await request(
        url,
        {
          method: 'PUT',
          body: body as unknown as BodyInit,
          headers: authorize('PUT', url, body, config, { 'content-type': 'application/octet-stream' }),
        },
        120_000,
      );
      if (!answer.ok) throw fail('S3 upload', answer.status, await answer.text());
    },
    async get(name) {
      const url = target(name);
      const answer = await request(url, { headers: authorize('GET', url, Buffer.alloc(0), config, {}) }, 120_000);
      if (!answer.ok) throw fail('S3 download', answer.status, await answer.text());
      return Buffer.from(await answer.arrayBuffer());
    },
    async remove(name) {
      const url = target(name);
      const answer = await request(url, {
        method: 'DELETE',
        headers: authorize('DELETE', url, Buffer.alloc(0), config, {}),
      });
      if (!answer.ok && answer.status !== 404) throw fail('S3 delete', answer.status, await answer.text());
    },
  };
}

function github(config: GithubConfig): Remote {
  const repository = config.repository.trim();
  if (!/^[^/\s]+\/[^/\s]+$/.test(repository)) throw new Error('GitHub needs a repository in owner/repo form');
  if (!config.token.trim()) throw new Error('GitHub needs a token with contents write access');
  const folder = config.folder.trim().replace(/^\/+|\/+$/g, '') || FOLDER;
  // TERSIO_GITHUB_API is a test seam: the shipped value is the real API and the panel never sets it.
  const api = `${(process.env.TERSIO_GITHUB_API ?? 'https://api.github.com').replace(/\/+$/, '')}/repos/${repository}/contents`;
  const headers = {
    authorization: `Bearer ${config.token.trim()}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'tersio',
  };
  const ref = config.branch.trim() ? `?ref=${encodeURIComponent(config.branch.trim())}` : '';

  return {
    async list() {
      const answer = await fetch(`${api}/${folder}${ref}`, { headers, signal: AbortSignal.timeout(30_000) });
      if (answer.status === 404) return [];
      if (!answer.ok) throw fail('GitHub listing', answer.status, await answer.text());
      const rows = (await answer.json()) as Array<{ name?: string; size?: number; type?: string }>;
      // The contents API carries no per-file date; the timestamped name is the only order there is.
      return rows
        .filter((row) => row.type === 'file' && isRemoteBackupName(row.name ?? ''))
        .map((row) => ({ name: row.name ?? '', bytes: row.size ?? 0, mtime: 0 }))
        .toSorted((a, b) => b.name.localeCompare(a.name));
    },
    async put(name, body) {
      // The contents API refuses a file above ~100 MB; say so instead of failing at the request.
      if (body.length > 90 * 1024 * 1024) throw new Error('this backup is larger than GitHub accepts in one file');
      const url = `${api}/${folder}/${encodeURIComponent(name)}`;
      // An existing file needs its blob sha, or GitHub refuses the write.
      const existing = await fetch(`${url}${ref}`, { headers, signal: AbortSignal.timeout(30_000) });
      const sha = existing.ok ? ((await existing.json()) as { sha?: string }).sha : undefined;
      const answer = await fetch(url, {
        method: 'PUT',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          message: `tersio: backup ${name}`,
          content: body.toString('base64'),
          ...(sha ? { sha } : {}),
          ...(config.branch.trim() ? { branch: config.branch.trim() } : {}),
        }),
        signal: AbortSignal.timeout(120_000),
      });
      if (!answer.ok) throw fail('GitHub upload', answer.status, await answer.text());
    },
    async get(name) {
      const answer = await fetch(`${api}/${folder}/${encodeURIComponent(name)}${ref}`, {
        headers: { ...headers, accept: 'application/vnd.github.raw' },
        signal: AbortSignal.timeout(120_000),
      });
      if (!answer.ok) throw fail('GitHub download', answer.status, await answer.text());
      return Buffer.from(await answer.arrayBuffer());
    },
    async remove(name) {
      const url = `${api}/${folder}/${encodeURIComponent(name)}`;
      const existing = await request(`${url}${ref}`, { headers });
      if (existing.status === 404) return;
      if (!existing.ok) throw fail('GitHub lookup', existing.status, await existing.text());
      const sha = ((await existing.json()) as { sha?: string }).sha;
      if (!sha) throw new Error(`GitHub did not return a sha for ${name}`);
      const answer = await request(url, {
        method: 'DELETE',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          message: `tersio: remove ${name}`,
          sha,
          ...(config.branch.trim() ? { branch: config.branch.trim() } : {}),
        }),
      });
      if (!answer.ok && answer.status !== 404) throw fail('GitHub delete', answer.status, await answer.text());
    },
  };
}

function azure(config: AzureConfig): Remote {
  const account = config.account.trim().toLowerCase();
  const container = config.container.trim().toLowerCase();
  const sas = normalizeAzureSas(config.sas);
  if (!/^[a-z0-9]{3,24}$/.test(account))
    throw new Error('Azure needs a storage account name with 3-24 lowercase letters or numbers');
  if (
    container.length < 3 ||
    container.length > 63 ||
    !/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(container) ||
    container.includes('--')
  )
    throw new Error('Azure needs a valid container name');
  if (!sas || !/(?:^|&)sig=/.test(sas))
    throw new Error('Azure needs a container SAS token with read, write, list, and delete');

  // TERSIO_AZURE_BLOB_API is a test seam: the shipped value is the account's real Blob endpoint.
  const endpoint = (process.env.TERSIO_AZURE_BLOB_API ?? `https://${account}.blob.core.windows.net`).replace(
    /\/+$/,
    '',
  );
  const base = `${endpoint}/${encodeURIComponent(container)}`;
  const prefix = config.prefix.trim().replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/');
  const prefixPath = [prefix, FOLDER].filter(Boolean).map(azurePath).join('/');
  const blobPrefix = `${prefix ? `${prefix}/` : ''}${FOLDER}/`;
  const headers = { 'x-ms-version': '2021-12-02' };
  const withSas = (url: string, query = ''): string => {
    const parts = [query, sas].filter(Boolean).join('&');
    return parts ? `${url}?${parts}` : url;
  };
  const blobUrl = (name: string): string => `${base}/${prefixPath}/${encodeURIComponent(name)}`;

  return {
    async list() {
      const entries: RemoteEntry[] = [];
      let marker = '';
      // A container can paginate; stop at 100 pages or a repeated marker so a broken server cannot loop.
      for (let page = 0; page < 100; page += 1) {
        const query = new URLSearchParams({ restype: 'container', comp: 'list', prefix: blobPrefix });
        if (marker) query.set('marker', marker);
        const answer = await request(withSas(base, query.toString()), { headers });
        if (!answer.ok) throw fail('Azure listing', answer.status, await answer.text());
        const xml = await answer.text();
        for (const block of xml.matchAll(/<Blob>([\s\S]*?)<\/Blob>/g)) {
          const name = decodeXml(block[1].match(/<Name>([\s\S]*?)<\/Name>/)?.[1] ?? '');
          const leaf = name.split('/').filter(Boolean).at(-1) ?? '';
          if (!leaf.endsWith(REMOTE_EXT)) continue;
          entries.push({
            name: leaf,
            bytes: Number(block[1].match(/<Content-Length>(\d+)<\/Content-Length>/)?.[1] ?? 0),
            mtime: Date.parse(decodeXml(block[1].match(/<Last-Modified>([^<]+)<\/Last-Modified>/)?.[1] ?? '')) || 0,
          });
        }
        const next = decodeXml(xml.match(/<NextMarker>([\s\S]*?)<\/NextMarker>/)?.[1] ?? '').trim();
        if (!next || next === marker) break;
        marker = next;
      }
      return entries.toSorted(newestFirst);
    },
    async put(name, body) {
      const answer = await request(
        withSas(blobUrl(name)),
        {
          method: 'PUT',
          body: body as unknown as BodyInit,
          headers: {
            ...headers,
            'x-ms-blob-type': 'BlockBlob',
            'content-type': 'application/octet-stream',
          },
        },
        120_000,
      );
      if (!answer.ok) throw fail('Azure upload', answer.status, await answer.text());
    },
    async get(name) {
      const answer = await request(withSas(blobUrl(name)), { headers }, 120_000);
      if (!answer.ok) throw fail('Azure download', answer.status, await answer.text());
      return Buffer.from(await answer.arrayBuffer());
    },
    async remove(name) {
      const answer = await request(withSas(blobUrl(name)), { method: 'DELETE', headers });
      if (!answer.ok && answer.status !== 404) throw fail('Azure delete', answer.status, await answer.text());
    },
  };
}

/** The remote a saved configuration names; a missing field throws before any request is made. */
export function remoteFor(config: SyncConfig): Remote {
  if (config.mode === 'webdav') return webdav(config.webdav);
  if (config.mode === 's3') return s3(config.s3);
  if (config.mode === 'github') return github(config.github);
  if (config.mode === 'azure') return azure(config.azure);
  throw new Error(`unknown sync target: ${String(config.mode)}`);
}
