import type { Readable } from 'node:stream';
import { GetObjectCommand, HeadObjectCommand, NoSuchKey, NotFound, type S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';

export interface StoredObject {
  body: Readable;
  contentType: string;
  /** Bytes in this response (the range, if one was asked for). */
  contentLength: number;
  /** "bytes start-end/total" when a range was served. */
  contentRange: string | null;
  etag: string | null;
}

export interface ObjectStore {
  readonly bucket: string;
  put(key: string, body: Readable | Buffer, contentType: string): Promise<void>;
  /** Size in bytes, or null if the object does not exist. */
  head(key: string): Promise<{ size: number; contentType: string } | null>;
  /** Streams the object (optionally an HTTP byte range, e.g. "bytes=0-1023"). null if it does not exist. */
  get(key: string, range?: string): Promise<StoredObject | null>;
}

export class S3ObjectStore implements ObjectStore {
  constructor(
    private readonly s3: S3Client,
    readonly bucket: string,
    private readonly opts: { serverSideEncryption?: boolean } = {},
  ) {}

  async put(key: string, body: Readable | Buffer, contentType: string): Promise<void> {
    // Multipart streaming upload: recordings are never buffered whole in memory.
    await new Upload({
      client: this.s3,
      params: {
        Bucket: this.bucket, Key: key, Body: body, ContentType: contentType,
        ...(this.opts.serverSideEncryption === false ? {} : { ServerSideEncryption: 'AES256' as const }),
      },
    }).done();
  }

  async head(key: string) {
    try {
      const r = await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { size: r.ContentLength ?? 0, contentType: r.ContentType ?? 'application/octet-stream' };
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
  }

  async get(key: string, range?: string): Promise<StoredObject | null> {
    try {
      const r = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key, ...(range ? { Range: range } : {}) }));
      return {
        body: r.Body as Readable,
        contentType: r.ContentType ?? 'application/octet-stream',
        contentLength: r.ContentLength ?? 0,
        contentRange: r.ContentRange ?? null,
        etag: r.ETag ?? null,
      };
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
  }
}

function isMissing(err: unknown): boolean {
  if (err instanceof NoSuchKey || err instanceof NotFound) return true;
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === 'NotFound' || e?.name === 'NoSuchKey' || e?.$metadata?.httpStatusCode === 404;
}

/** In-memory store for tests and for running without S3. */
export class MemoryObjectStore implements ObjectStore {
  readonly bucket = 'memory';
  readonly objects = new Map<string, { data: Buffer; contentType: string }>();

  async put(key: string, body: Readable | Buffer, contentType: string): Promise<void> {
    if (Buffer.isBuffer(body)) {
      this.objects.set(key, { data: body, contentType });
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of body) chunks.push(Buffer.from(c as Buffer));
    this.objects.set(key, { data: Buffer.concat(chunks), contentType });
  }

  async head(key: string) {
    const o = this.objects.get(key);
    return o ? { size: o.data.length, contentType: o.contentType } : null;
  }

  async get(key: string, range?: string): Promise<StoredObject | null> {
    const o = this.objects.get(key);
    if (!o) return null;
    const { Readable } = await import('node:stream');
    const total = o.data.length;
    const r = range ? parseRange(range, total) : null;
    const slice = r ? o.data.subarray(r.start, r.end + 1) : o.data;
    return {
      body: Readable.from(slice), contentType: o.contentType, contentLength: slice.length,
      contentRange: r ? `bytes ${r.start}-${r.end}/${total}` : null, etag: null,
    };
  }
}

/** Single-range "bytes=a-b" / "bytes=a-" / "bytes=-n" parser. null = unsatisfiable or malformed. */
export function parseRange(header: string, total: number): { start: number; end: number } | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '') || total === 0) return null;
  let start: number;
  let end: number;
  if (m[1] === '') {
    const n = Number(m[2]);
    if (n === 0) return null;
    start = Math.max(0, total - n);
    end = total - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? total - 1 : Math.min(Number(m[2]), total - 1);
  }
  if (start > end || start >= total) return null;
  return { start, end };
}
