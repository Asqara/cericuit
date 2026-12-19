import {createHash, createHmac, randomBytes, randomUUID, timingSafeEqual} from 'node:crypto';
import type {IncomingMessage} from 'node:http';
import * as cookie from 'cookie';
import type {Request, Response} from 'express';
import nodemailer from 'nodemailer';
import type {Pool} from 'pg';
import {z} from 'zod';
import type {Config} from './config.js';
import {inTransaction} from './database.js';
import {addressOf, HttpError, readInput, RequestLimits} from './http.js';
import {avatars, type Avatar} from '../shared/protocol.js';

const defaultAvatar = avatars[0];
const authMaxAge = 30 * 24 * 60 * 60;
const guestMaxAge = 90 * 24 * 60 * 60;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const guestPattern = /^([\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12})\.(\d{10})\.([A-Za-z0-9_-]{43})$/;
const magicRequest = z.object({
  email: z.string().trim().max(254).toLowerCase().pipe(z.email('Masukkan alamat email yang valid.')),
  next: z.string().max(1024).optional(),
});

export interface User {
  id: string;
  email: string;
  name: string;
  avatar: Avatar;
}

export interface Identity {
  userId?: string;
  guestId?: string;
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function safeDestination(next: string | undefined, origin: string): string {
  if (!next?.startsWith('/') || next.startsWith('//') || next.includes('\\') || /[\x00-\x1f\x7f]/.test(next)) return '/ruangku';
  const parsed = new URL(next, origin);
  const path = parsed.pathname;
  if (parsed.origin !== origin || path === '/api' || path.startsWith('/api/') || path === '/ws') return '/ruangku';
  return path + parsed.search + parsed.hash;
}

function profileName(email: string): string {
  const name = email.split('@')[0].replace(/[._+\-]+/g, ' ').trim();
  return [...name].length >= 2 ? [...name].slice(0, 24).join('') : 'Host';
}

export class Auth {
  private readonly authCookie: string;
  private readonly guestCookie: string;
  private readonly cookieFlags;
  private readonly transport;

  constructor(private readonly pool: Pool, private readonly config: Config, private readonly limits: RequestLimits) {
    const prefix = config.secureCookies ? '__Host-' : '';
    this.authCookie = prefix + 'cericuit_session';
    this.guestCookie = prefix + 'cericuit_guest';
    this.cookieFlags = {path: '/', secure: config.secureCookies, httpOnly: true, sameSite: 'lax'} as const;
    this.transport = nodemailer.createTransport({
      host: config.SMTP_HOST,
      port: config.SMTP_PORT,
      secure: config.SMTP_SECURE,
      requireTLS: config.SMTP_REQUIRE_TLS ?? (config.NODE_ENV === 'production' && !config.SMTP_SECURE),
      auth: config.SMTP_USER ? {user: config.SMTP_USER, pass: config.SMTP_PASSWORD} : undefined,
      connectionTimeout: 8_000,
      greetingTimeout: 8_000,
      socketTimeout: 12_000,
    });
  }

  private requestToken(req: IncomingMessage): string | undefined {
    const token = cookie.parse(req.headers.cookie ?? '')[this.authCookie];
    return token && tokenPattern.test(token) ? token : undefined;
  }

  async currentUser(req: IncomingMessage): Promise<User | null> {
    const token = this.requestToken(req);
    if (!token) return null;
    const {rows} = await this.pool.query<User>(
      `SELECT u.id, u.email, u.name, u.avatar FROM auth_sessions AS a
       JOIN users AS u ON u.id = a.user_id
       WHERE a.token_hash = $1 AND a.expires_at > now()`,
      [tokenHash(token)],
    );
    return rows[0] ?? null;
  }

  async requireUser(req: IncomingMessage): Promise<User> {
    const user = await this.currentUser(req);
    if (!user) throw new HttpError(401, 'LOGIN_REQUIRED', 'Masuk dulu untuk melanjutkan.');
    return user;
  }

  private guestSignature(id: string, expires: string): string {
    return createHmac('sha256', this.config.SESSION_SECRET).update(`guest-v2:${id}:${expires}`).digest('base64url');
  }

  currentGuest(req: IncomingMessage): string | undefined {
    const value = cookie.parse(req.headers.cookie ?? '')[this.guestCookie];
    const match = value?.match(guestPattern);
    if (!match) return undefined;
    const [, id, expires, signature] = match;
    if (Number(expires) <= Math.floor(Date.now() / 1000)) return undefined;
    return timingSafeEqual(Buffer.from(signature), Buffer.from(this.guestSignature(id, expires))) ? id : undefined;
  }

  ensureGuest(req: IncomingMessage, res: Response): string {
    const current = this.currentGuest(req);
    if (current) return current;
    const id = randomUUID();
    const expires = String(Math.floor(Date.now() / 1000) + guestMaxAge);
    res.append('Set-Cookie', cookie.serialize(this.guestCookie, `${id}.${expires}.${this.guestSignature(id, expires)}`, {
      ...this.cookieFlags, maxAge: guestMaxAge,
    }));
    return id;
  }

  clearGuest(res: Response): void {
    res.append('Set-Cookie', cookie.serialize(this.guestCookie, '', {...this.cookieFlags, maxAge: 0}));
  }

  async resolveIdentity(req: IncomingMessage): Promise<Identity> {
    const user = await this.currentUser(req);
    return {userId: user?.id, guestId: this.currentGuest(req)};
  }

  async requestLink(req: Request, res: Response): Promise<void> {
    const {email, next} = readInput(magicRequest, req.body);
    await this.limits.check(res, 'magic-ip', addressOf(req), 25, 3_600);
    await this.limits.check(res, 'magic-email', email, 5, 3_600);
    const destination = safeDestination(next, this.config.origin);
    const token = randomBytes(32).toString('base64url');
    const hash = tokenHash(token);
    await this.pool.query(
      `INSERT INTO magic_links (token_hash, email, destination, expires_at)
       VALUES ($1, $2, $3, now() + interval '15 minutes')`,
      [hash, email, destination],
    );
    const url = new URL('/api/auth/verify', this.config.origin);
    url.searchParams.set('token', token);
    try {
      await this.transport.sendMail({
        from: this.config.MAIL_FROM,
        to: email,
        subject: 'Tautan masuk Cericuit',
        text: `Ketuk tautan ini untuk masuk ke Cericuit:\n\n${url.href}\n\nTautan berlaku 15 menit dan hanya bisa dipakai sekali. Abaikan email ini jika kamu tidak memintanya.`,
        disableFileAccess: true,
        disableUrlAccess: true,
      });
    } catch {
      await this.pool.query('DELETE FROM magic_links WHERE token_hash = $1', [hash]);
      console.error(JSON.stringify({level: 'error', event: 'email_delivery_failed'}));
      throw new HttpError(503, 'EMAIL_UNAVAILABLE', 'Tautan belum terkirim. Coba lagi sebentar.');
    }
  }

  async linkIsAvailable(token: string): Promise<boolean> {
    if (!tokenPattern.test(token)) return false;
    const result = await this.pool.query('SELECT 1 FROM magic_links WHERE token_hash = $1 AND expires_at > now()', [tokenHash(token)]);
    return result.rowCount === 1;
  }

  async redeemLink(token: string, res: Response): Promise<string | null> {
    if (!tokenPattern.test(token)) return null;
    const hash = tokenHash(token);
    const sessionToken = randomBytes(32).toString('base64url');
    const destination = await inTransaction(this.pool, async (client) => {
      const link = await client.query<{email: string}>(`SELECT email FROM magic_links WHERE token_hash = $1 AND expires_at > now()`, [hash]);
      const match = link.rows[0];
      if (!match) return null;
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1), 404216)', [match.email]);
      const consumed = await client.query<{email: string; destination: string}>(
        `DELETE FROM magic_links WHERE token_hash = $1 AND expires_at > now() RETURNING email, destination`,
        [hash],
      );
      const result = consumed.rows[0];
      if (!result) return null;
      const account = await client.query<{id: string}>(
        `INSERT INTO users (id, email, name, avatar) VALUES ($1, $2, $3, $4)
         ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email RETURNING id`,
        [randomUUID(), result.email, profileName(result.email), defaultAvatar],
      );
      await client.query(
        `INSERT INTO auth_sessions (token_hash, user_id, expires_at)
         VALUES ($1, $2, now() + make_interval(secs => $3))`,
        [tokenHash(sessionToken), account.rows[0].id, authMaxAge],
      );
      return safeDestination(result.destination, this.config.origin);
    });
    if (destination !== null) {
      res.append('Set-Cookie', cookie.serialize(this.authCookie, sessionToken, {...this.cookieFlags, maxAge: authMaxAge}));
    }
    return destination;
  }

  async logout(req: IncomingMessage, res: Response): Promise<string | undefined> {
    const token = this.requestToken(req);
    res.append('Set-Cookie', cookie.serialize(this.authCookie, '', {...this.cookieFlags, maxAge: 0}));
    if (!token) return undefined;
    const result = await this.pool.query<{user_id: string}>(
      'DELETE FROM auth_sessions WHERE token_hash = $1 RETURNING user_id', [tokenHash(token)],
    );
    return result.rows[0]?.user_id;
  }
}
