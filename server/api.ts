import {randomUUID} from 'node:crypto';
import {Router, urlencoded} from 'express';
import type {Pool} from 'pg';
import {z} from 'zod';
import {avatars, type Access, type SessionStatus} from '../shared/protocol.js';
import type {Auth} from './auth.js';
import {inTransaction} from './database.js';
import {addressOf, HttpError, inviteCode, notFound, readInput, sessionEnded, uuid, type RequestLimits} from './http.js';
import type {Realtime} from './realtime.js';
import {completeInput, draftInput, type Rooms} from './rooms.js';

type Dependencies = {pool: Pool; auth: Auth; limits: RequestLimits; realtime: Realtime; rooms: Rooms};
type PublicSession = {id: string; code: string; occupied: number; status: SessionStatus; name: string; stamp: string};
type Invite = Omit<PublicSession, 'code' | 'stamp'> & {access: Access; revoked_at: Date | null; member: boolean};

const guestProfile = z.object({
  name: z.string().max(96).trim().transform((name) => name.replace(/\s+/gu, ' ')).refine(
    (name) => [...name].length >= 2 && [...name].length <= 24 && !/\p{Cc}/u.test(name),
    'Nama harus 2–24 karakter.',
  ),
  avatar: z.enum(avatars),
});
const reportBody = z.object({reason: z.string().trim().min(3).max(500).refine((value) => !value.includes('\0'))});
const verificationForm = urlencoded({extended: false, limit: '4kb', parameterLimit: 5});
const discoveryQuery = z.object({
  q: z.string().trim().max(80).refine((value) => !value.includes('\0')).optional(),
  cursor: z.string().regex(/^[A-Za-z0-9_-]+$/).max(200).optional(),
});
const cursorValue = z.tuple([z.iso.datetime(), uuid]);
const occupancy = `(1 + (SELECT count(*)::integer FROM jsonb_array_elements(s.data->'players') AS player(p)
  WHERE (p->>'host')::boolean = false
    AND (p->>'disconnectAt' IS NULL OR (p->>'disconnectAt')::bigint > EXTRACT(epoch FROM now()) * 1000))) AS occupied`;

function readCursor(cursor?: string): [string | null, string | null] {
  if (!cursor) return [null, null];
  try {
    return cursorValue.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
  } catch {
    throw new HttpError(400, 'BAD_CURSOR', 'Halaman ruang sudah tidak tersedia.');
  }
}

export function createApi({pool, auth, limits, realtime, rooms}: Dependencies) {
  const api = Router();
  async function refreshMetadataAfterSave(sessionId: string) {
    try {
      await realtime.refreshRoomMetadata(sessionId);
    } catch (error) {
      // HTTP visibility uses the saved settings immediately. A later WebSocket sync
      // also reads those settings, so a notification failure cannot undo the save.
      console.error(JSON.stringify({level: 'error', event: 'room_metadata_publish_failed',
        code: error && typeof error === 'object' && 'code' in error ? error.code : undefined}));
    }
  }

  api.get('/me', async (req, res) => {
    res.json({user: await auth.currentUser(req)});
  });
  api.delete('/me', async (req, res) => {
    const user = await auth.requireUser(req);
    const guestId = auth.currentGuest(req);
    if (guestId) {
      await realtime.deleteGuest(guestId);
      await pool.query('DELETE FROM room_reports WHERE reporter_guest_id = $1', [guestId]);
    }
    const sessionIds = await rooms.eraseAccount(user);
    realtime.accountDeleted(user.id, sessionIds);
    await auth.logout(req, res);
    auth.clearGuest(res);
    res.json({ok: true});
  });
  api.delete('/guest', async (req, res) => {
    const guestId = auth.currentGuest(req);
    if (guestId) {
      await realtime.deleteGuest(guestId);
      await pool.query('DELETE FROM room_reports WHERE reporter_guest_id = $1', [guestId]);
    }
    auth.clearGuest(res);
    res.json({ok: true});
  });
  api.post('/auth/link', async (req, res) => {
    await auth.requestLink(req, res);
    res.status(202).json({ok: true});
  });
  api.get('/auth/verify', async (req, res) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    if ([req.get('Sec-Purpose'), req.get('Purpose'), req.get('X-Moz')].some((value) => /prefetch|prerender/i.test(value ?? ''))
        || req.method === 'HEAD') {
      res.status(204).end();
      return;
    }
    await limits.check(res, 'magic-verify-read', addressOf(req), 100, 600);
    const token = req.query.token;
    if (typeof token !== 'string' || !await auth.linkIsAvailable(token)) {
      res.redirect(303, '/masuk?error=token');
      return;
    }
    // linkIsAvailable validates that token has only base64url characters before interpolation.
    // Send the origin on form POST while keeping the token out of Referer.
    res.setHeader('Referrer-Policy', 'strict-origin');
    res.type('html').send(`<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="strict-origin">
<title>Masuk ke Cericuit</title>
<link rel="stylesheet" href="/assets/verify.css">
</head>
<body>
<main>
<img src="/assets/cuit.svg" alt="" width="96" height="78">
<h1>Masuk ke Cericuit</h1>
<p>Konfirmasi untuk melanjutkan dengan tautan dari emailmu.</p>
<form method="post" action="/api/auth/verify">
<input type="hidden" name="token" value="${token}">
<button type="submit">Masuk ke Cericuit</button>
</form>
</main>
</body>
</html>`);
  });
  api.post('/auth/verify', verificationForm, async (req, res) => {
    await limits.check(res, 'magic-verify-submit', addressOf(req), 100, 600);
    const token = req.body?.token;
    const destination = typeof token === 'string' ? await auth.redeemLink(token, res) : null;
    res.redirect(303, destination ?? '/masuk?error=token');
  });
  api.post('/auth/logout', async (req, res) => {
    const userId = await auth.logout(req, res);
    if (userId) realtime.disconnectAccount(userId);
    res.json({ok: true});
  });

  api.get('/rooms', async (req, res) => {
    const owner = await auth.requireUser(req);
    res.json({rooms: await rooms.list(owner.id)});
  });
  api.post('/rooms', async (req, res) => {
    const owner = await auth.requireUser(req);
    res.status(201).json(await rooms.create(owner.id));
  });
  api.get('/rooms/:id', async (req, res) => {
    const owner = await auth.requireUser(req);
    res.json(await rooms.get(owner.id, readInput(uuid, req.params.id)));
  });
  api.put('/rooms/:id/draft', async (req, res) => {
    const owner = await auth.requireUser(req);
    res.json(await rooms.putDraft(owner.id, readInput(uuid, req.params.id), readInput(draftInput, req.body)));
  });
  api.put('/rooms/:id', async (req, res) => {
    const owner = await auth.requireUser(req);
    const saved = await rooms.save(owner, readInput(uuid, req.params.id), readInput(completeInput, req.body), false);
    if ('room' in saved && saved.room.active) await refreshMetadataAfterSave(saved.room.active.id);
    res.json(saved);
  });
  api.post('/rooms/:id/open', async (req, res) => {
    const owner = await auth.requireUser(req);
    const opened = await rooms.save(owner, readInput(uuid, req.params.id), readInput(completeInput, req.body), true);
    if ('id' in opened) await refreshMetadataAfterSave(opened.id);
    res.json(opened);
  });
  api.post('/rooms/:id/reopen', async (req, res) => {
    const owner = await auth.requireUser(req);
    res.json(await rooms.reopen(owner, readInput(uuid, req.params.id)));
  });
  api.delete('/rooms/:id', async (req, res) => {
    const owner = await auth.requireUser(req);
    await rooms.remove(owner.id, readInput(uuid, req.params.id));
    res.json({ok: true});
  });
  api.get('/collections', async (req, res) => {
    const owner = await auth.requireUser(req);
    res.json({collections: await rooms.listCollections(owner.id)});
  });
  api.get('/collections/:id', async (req, res) => {
    const owner = await auth.requireUser(req);
    res.json({collection: await rooms.collection(owner.id, readInput(uuid, req.params.id))});
  });

  api.get('/explore', async (req, res) => {
    await limits.check(res, 'explore-ip', addressOf(req), 180, 60);
    const {q, cursor} = readInput(discoveryQuery, req.query);
    const [stamp, id] = readCursor(cursor);
    const {rows} = await pool.query<PublicSession>(
      `SELECT s.id, s.status, i.code, r.name,
              to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS stamp, ${occupancy}
       FROM sessions AS s JOIN rooms AS r ON r.id = s.room_id
       JOIN invite_codes AS i ON i.session_id = s.id AND i.revoked_at IS NULL
       WHERE s.status <> 'closed' AND r.access = 'public'
         AND ($1 = '' OR strpos(lower(r.name), lower($1)) > 0)
         AND ($2::timestamptz IS NULL OR (s.created_at, s.id) < ($2::timestamptz, $3::uuid))
       ORDER BY s.created_at DESC, s.id DESC LIMIT 51`,
      [q ?? '', stamp, id],
    );
    const last = rows[49];
    res.json({
      rooms: rows.slice(0, 50).map(({stamp: _stamp, ...room}) => room),
      nextCursor: rows.length > 50 ? Buffer.from(JSON.stringify([last.stamp, last.id])).toString('base64url') : null,
    });
  });

  api.get('/invites/:code', async (req, res) => {
    await limits.check(res, 'invite-ip', addressOf(req), 100, 60);
    const code = readInput(inviteCode, req.params.code);
    const {userId, guestId} = await auth.resolveIdentity(req);
    const {rows} = await pool.query<Invite>(
      `SELECT s.id, s.status, r.name, r.access, i.revoked_at, ${occupancy},
              (COALESCE(s.host_user_id = $2, false) OR EXISTS (SELECT 1 FROM session_members AS m
               WHERE m.session_id = s.id AND m.identity = $3 AND m.status = 'member')) AS member
       FROM invite_codes AS i JOIN sessions AS s ON s.id = i.session_id
       JOIN rooms AS r ON r.id = s.room_id WHERE i.code = $1`,
      [code, userId ?? null, guestId ? 'guest:' + guestId : null],
    );
    const row = rows[0];
    if (!row) throw new HttpError(404, 'INVITE_NOT_FOUND', 'Kode ruang tidak ditemukan.');
    if (row.status === 'closed') sessionEnded();
    if (row.revoked_at) throw new HttpError(410, 'INVITE_REVOKED', 'Undangan sudah diganti. Minta kode baru ke host.');
    const {revoked_at: _revoked, ...invite} = row;
    res.json(invite);
  });
  api.post('/invites/:code/join', async (req, res) => {
    await limits.check(res, 'join-ip', addressOf(req), 60, 60);
    const code = readInput(inviteCode, req.params.code);
    const profile = readInput(guestProfile, req.body);
    const identity = await auth.resolveIdentity(req);
    const guestId = identity.guestId ?? auth.ensureGuest(req, res);
    const joined = await realtime.join(code, {...identity, guestId}, profile);
    res.status(200).json({id: joined.sessionId, playerId: joined.playerId});
  });
  api.get('/sessions/:id/invite', async (req, res) => {
    const host = await auth.requireUser(req);
    const id = readInput(uuid, req.params.id);
    const result = await pool.query<{code: string | null; status: SessionStatus}>(
      `SELECT i.code, s.status FROM sessions AS s
       LEFT JOIN invite_codes AS i ON i.session_id = s.id AND i.revoked_at IS NULL
       WHERE s.id = $1 AND s.host_user_id = $2`,
      [id, host.id],
    );
    const row = result.rows[0];
    if (!row) notFound();
    if (row.status === 'closed') sessionEnded();
    if (!row.code) notFound();
    res.json({code: row.code});
  });
  api.post('/sessions/:id/report', async (req, res) => {
    await limits.check(res, 'report-ip', addressOf(req), 25, 3600);
    const id = readInput(uuid, req.params.id);
    const {reason} = readInput(reportBody, req.body);
    const identity = await auth.resolveIdentity(req);
    const guestId = identity.userId ? null : identity.guestId ?? auth.ensureGuest(req, res);
    await inTransaction(pool, async (client) => {
      const result = await client.query(
        `SELECT 1 FROM sessions AS s JOIN rooms AS r ON r.id = s.room_id
         WHERE s.id = $1 AND s.status <> 'closed' AND r.access = 'public' FOR SHARE OF s`,
        [id],
      );
      if (!result.rowCount) notFound();
      await client.query(
        `INSERT INTO room_reports (id, session_id, reporter_user_id, reporter_guest_id, reason) VALUES
         ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
        [randomUUID(), id, identity.userId ?? null, guestId, reason],
      );
    });
    res.status(202).json({ok: true});
  });
  return api;
}
