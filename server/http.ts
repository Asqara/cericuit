import type {Request, Response} from 'express';
import {createHmac} from 'node:crypto';
import type {Pool} from 'pg';
import {z} from 'zod';

export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export function readInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    const detail = result.error.issues[0]?.message || 'Data tidak valid.';
    throw new HttpError(400, 'BAD_INPUT', detail);
  }
  return result.data;
}

export const uuid = z.uuid();
export const inviteCode = z.string().trim().toUpperCase().regex(/^[A-Z0-9]{6,32}$/, 'Masukkan kode undangan yang valid.');

export function notFound(): never {
  throw new HttpError(404, 'NOT_FOUND', 'Halaman ini tidak ditemukan.');
}

export function sessionEnded(): never {
  throw new HttpError(410, 'SESSION_CLOSED', 'Sesi sudah selesai.');
}

export function addressOf(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

export class RequestLimits {
  constructor(private readonly pool: Pool, private readonly secret: string) {}

  async check(res: Response, scope: string, value: string, limit: number, seconds: number): Promise<void> {
    const bucket = createHmac('sha256', this.secret).update(scope).update('\0').update(value).digest('hex');
    const {rows} = await this.pool.query<{hits: number; retry: number}>(
      `INSERT INTO request_limits (bucket, hits, expires_at)
       VALUES ($1, 1, now() + make_interval(secs => $2))
       ON CONFLICT (bucket) DO UPDATE SET
         hits = CASE WHEN request_limits.expires_at <= now() THEN 1 ELSE LEAST(request_limits.hits + 1, 2147483647) END,
         expires_at = CASE WHEN request_limits.expires_at <= now() THEN EXCLUDED.expires_at ELSE request_limits.expires_at END
       RETURNING hits, GREATEST(1, CEIL(EXTRACT(epoch FROM (expires_at - now()))))::integer AS retry`,
      [bucket, seconds],
    );
    const row = rows[0];
    if (row.hits > limit) {
      res.setHeader('Retry-After', String(row.retry));
      throw new HttpError(429, 'RATE_LIMITED', 'Terlalu banyak percobaan. Coba lagi sebentar.');
    }
  }
}
