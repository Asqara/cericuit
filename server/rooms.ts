import {randomInt, randomUUID} from 'node:crypto';
import type {Pool, PoolClient} from 'pg';
import {z} from 'zod';
import {avatars, type Avatar, type Card} from '../shared/protocol.js';
import type {User} from './auth.js';
import {inTransaction} from './database.js';
import {initialGame} from './game.js';
import {HttpError, notFound} from './http.js';

type Access = 'private' | 'public';
type SessionStatus = 'lobby' | 'playing';
type Active = {id: string; code: string; status: SessionStatus};
type DraftCard = {text: string; category?: string};
type CollectionRow = {id: string; name: string; version: number; cards: Card[]};
type RoomRow = {
  id: string; name: string; access: Access; collection_id: string | null; saved: boolean;
  draft: Draft; revision: number; collection_name: string | null;
};

const segment = z.string().refine((value) => !value.includes('\0'), 'Teks berisi karakter yang tidak didukung.');
const draftCard = z.object({
  text: segment.pipe(z.string().max(1000)),
  category: segment.pipe(z.string().max(240)).optional(),
});
const draftSchema = z.object({
  name: segment.pipe(z.string().max(160)),
  access: z.enum(['private', 'public']),
  collectionId: z.uuid().nullable().default(null),
  collectionName: segment.pipe(z.string().max(160)),
  collectionVersion: z.number().int().positive().optional(),
  cards: z.array(draftCard).max(500, 'Maksimal 500 kartu dalam satu koleksi.'),
});
export const draftInput = draftSchema.extend({revision: z.number().int().min(0).max(2_147_483_646)});
export const completeInput = draftInput.extend({
  hostName: segment.pipe(z.string().trim().refine((value) =>
    [...value].length >= 2 && [...value].length <= 24 && !/\p{Cc}/u.test(value),
  'Nama host harus 2–24 karakter.')).optional(),
  hostAvatar: z.enum(avatars).optional(),
});
export type Draft = z.output<typeof draftSchema>;
type DraftInput = z.output<typeof draftInput>;
type CompleteInput = z.output<typeof completeInput>;

const defaultDraft: Draft = {name: '', access: 'private', collectionId: null, collectionName: '', cards: []};

const selectRoom = `SELECT r.id, r.name, r.access, r.collection_id, r.saved, r.draft, r.revision, c.name AS collection_name
                    FROM rooms AS r LEFT JOIN collections AS c ON c.id = r.collection_id`;
const selectCollection = `SELECT c.id, c.name, c.version, v.cards
                           FROM collections AS c JOIN collection_versions AS v ON v.collection_id = c.id AND v.version = c.version`;
const selectActive = `SELECT s.id, i.code, s.status FROM sessions AS s
                       JOIN invite_codes AS i ON i.session_id = s.id AND i.revoked_at IS NULL
                       WHERE s.room_id = $1 AND s.status <> 'closed'`;

function toDraftCard(card: Card): DraftCard {
  return {text: card.question, ...(card.category ? {category: card.category} : {})};
}

function toDraft(room: RoomRow, collection: CollectionRow): Draft {
  return {
    name: room.name, access: room.access, collectionId: collection.id,
    collectionName: collection.name, collectionVersion: collection.version, cards: collection.cards.map(toDraftCard),
  };
}

function summary(room: RoomRow, active: Active | null) {
  return {
    id: room.id, name: room.saved ? room.name : room.draft.name,
    access: room.saved ? room.access : room.draft.access, saved: room.saved,
    collectionId: room.collection_id, collectionName: room.collection_name, active,
  };
}

function presentCollection(collection: CollectionRow) {
  return {id: collection.id, name: collection.name, version: collection.version, cards: collection.cards.map(toDraftCard)};
}

function canonicalDraft(draft: Draft): string {
  return JSON.stringify(draftSchema.parse(draft));
}

function cleanTitle(value: string, label: string): string {
  const result = value.trim();
  const length = [...result].length;
  if (length < 2 || length > 80 || /\p{Cc}/u.test(result)) {
    throw new HttpError(400, 'BAD_INPUT', `${label} harus 2–80 karakter.`);
  }
  return result;
}

function cleanDraft(input: Draft): Draft {
  const name = cleanTitle(input.name, 'Nama ruang');
  const collectionName = cleanTitle(input.collectionName, 'Nama koleksi');
  if (!input.cards.length) throw new HttpError(400, 'NO_CARDS', 'Tambahkan minimal satu pertanyaan.');
  const cards = input.cards.map(({text, category}, index) => {
    const question = text.trim();
    const group = category?.trim();
    if (!question || [...question].length > 240) {
      throw new HttpError(400, 'BAD_CARD', `Pertanyaan ${index + 1} harus 1–240 karakter.`);
    }
    if (group && ([...group].length > 60 || /\p{Cc}/u.test(group))) {
      throw new HttpError(400, 'BAD_CARD', `Kategori pertanyaan ${index + 1} maksimal 60 karakter.`);
    }
    return {text: question, ...(group ? {category: group} : {})};
  });
  return {...input, name, collectionName, cards};
}

function draftWithStableIds(input: DraftCard[], previous: Card[]): Card[] {
  const idsByQuestion = new Map<string, string[]>();
  for (const card of previous) {
    const key = JSON.stringify([card.question, card.category ?? '']);
    const existing = idsByQuestion.get(key) ?? [];
    existing.push(card.id);
    idsByQuestion.set(key, existing);
  }
  return input.map(({text, category}) => ({
    id: idsByQuestion.get(JSON.stringify([text, category ?? '']))?.shift() ?? randomUUID(),
    question: text,
    ...(category ? {category} : {}),
  }));
}

async function lockOwner(client: PoolClient, id: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1), 401767)', [id]);
}

async function getRoom(db: Pool | PoolClient, id: string, ownerId: string, lock = false): Promise<RoomRow> {
  const result = await db.query<RoomRow>(
    `${selectRoom} WHERE r.id = $1 AND r.owner_id = $2${lock ? ' FOR UPDATE OF r' : ''}`,
    [id, ownerId],
  );
  return result.rows[0] ?? notFound();
}

async function getCollection(db: Pool | PoolClient, id: string, ownerId: string): Promise<CollectionRow> {
  const result = await db.query<CollectionRow>(`${selectCollection} WHERE c.id = $1 AND c.owner_id = $2`, [id, ownerId]);
  return result.rows[0] ?? notFound();
}

async function activeSession(db: Pool | PoolClient, id: string, lock = false): Promise<Active | null> {
  const result = await db.query<Active>(`${selectActive}${lock ? ' FOR UPDATE OF s' : ''}`, [id]);
  return result.rows[0] ?? null;
}

function revisionConflict(): never {
  throw new HttpError(409, 'DRAFT_CONFLICT', 'Draf sudah berubah. Buka ulang ruang untuk memuat perubahan terbaru.');
}

async function saveCollection(client: PoolClient, ownerId: string, draft: Draft): Promise<CollectionRow> {
  const current = draft.collectionId ? await getCollection(client, draft.collectionId, ownerId) : undefined;
  if (current?.name === draft.collectionName && JSON.stringify(current.cards.map(toDraftCard)) === JSON.stringify(draft.cards)) {
    return current;
  }
  if (current && draft.collectionVersion !== undefined && current.version !== draft.collectionVersion) {
    throw new HttpError(409, 'COLLECTION_CONFLICT', 'Koleksi sudah berubah. Pilih kembali koleksi terbaru.');
  }
  const id = current?.id ?? randomUUID();
  const version = current ? current.version + 1 : 1;
  const cards = draftWithStableIds(draft.cards, current?.cards ?? []);
  if (current) {
    await client.query('UPDATE collections SET name = $2, version = $3, updated_at = now() WHERE id = $1', [id, draft.collectionName, version]);
  } else {
    const result = await client.query<{count: number}>('SELECT count(*)::integer AS count FROM collections WHERE owner_id = $1', [ownerId]);
    if (result.rows[0].count >= 100) throw new HttpError(409, 'COLLECTION_LIMIT', 'Batas koleksi akun ini sudah tercapai.');
    await client.query('INSERT INTO collections (id, owner_id, name, version) VALUES ($1, $2, $3, $4)', [id, ownerId, draft.collectionName, version]);
  }
  await client.query(
    'INSERT INTO collection_versions (collection_id, version, cards) VALUES ($1, $2, $3::jsonb)',
    [id, version, JSON.stringify(cards)],
  );
  return {id, name: draft.collectionName, version, cards};
}

async function saveRoom(client: PoolClient, room: RoomRow, ownerId: string, draft: Draft): Promise<RoomRow> {
  const cleaned = cleanDraft(draft);
  const collection = await saveCollection(client, ownerId, cleaned);
  const next: RoomRow = {
    ...room, name: cleaned.name, access: cleaned.access, collection_id: collection.id,
    collection_name: collection.name, saved: true, revision: room.revision + 1,
  };
  next.draft = toDraft(next, collection);
  await client.query(
    `UPDATE rooms SET name = $2, access = $3, collection_id = $4, saved = true, draft = $5::jsonb,
     revision = $6, updated_at = now() WHERE id = $1`,
    [next.id, next.name, next.access, collection.id, JSON.stringify(next.draft), next.revision],
  );
  return next;
}

const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
async function openSession(client: PoolClient, room: RoomRow, host: User, profile?: {hostName?: string; hostAvatar?: Avatar}): Promise<Active> {
  const id = randomUUID();
  const data = initialGame({
    name: room.name, access: room.access,
    host: {id: 'user:' + host.id, name: profile?.hostName ?? host.name, avatar: profile?.hostAvatar ?? host.avatar},
  });
  await client.query(
    `INSERT INTO sessions (id, room_id, host_user_id, data) VALUES ($1, $2, $3, $4::jsonb)`,
    [id, room.id, host.id, JSON.stringify(data)],
  );
  for (let i = 0; i < 8; i++) {
    const code = Array.from({length: 8}, () => alphabet[randomInt(alphabet.length)]).join('');
    const result = await client.query(
      'INSERT INTO invite_codes (code, session_id) VALUES ($1, $2) ON CONFLICT (code) DO NOTHING RETURNING code',
      [code, id],
    );
    if (result.rowCount) return {id, code, status: 'lobby'};
  }
  throw new HttpError(503, 'INVITE_UNAVAILABLE', 'Undangan belum bisa dibuat. Coba lagi.');
}

export class Rooms {
  constructor(private readonly pool: Pool) {}

  async list(ownerId: string) {
    const result = await this.pool.query<RoomRow & {session_id: string | null; code: string; session_status: SessionStatus}>(
      `SELECT r.id, r.name, r.access, r.collection_id, r.saved, r.draft - 'cards' AS draft, r.revision,
              c.name AS collection_name, s.id AS session_id, s.status AS session_status, i.code
       FROM rooms AS r LEFT JOIN collections AS c ON c.id = r.collection_id
       LEFT JOIN sessions AS s ON s.room_id = r.id AND s.status <> 'closed'
       LEFT JOIN invite_codes AS i ON i.session_id = s.id AND i.revoked_at IS NULL
       WHERE r.owner_id = $1 ORDER BY r.updated_at DESC, r.id DESC`,
      [ownerId],
    );
    return result.rows.map((room) => summary(room, room.session_id ? {id: room.session_id, code: room.code, status: room.session_status} : null));
  }

  async listCollections(ownerId: string) {
    const {rows} = await this.pool.query<CollectionRow>(
      `${selectCollection} WHERE c.owner_id = $1 ORDER BY c.updated_at DESC, c.id DESC`, [ownerId],
    );
    return rows.map(presentCollection);
  }

  async collection(ownerId: string, id: string) {
    return presentCollection(await getCollection(this.pool, id, ownerId));
  }

  async create(ownerId: string) {
    return inTransaction(this.pool, async (client) => {
      await lockOwner(client, ownerId);
      const result = await client.query<{count: number}>('SELECT count(*)::integer AS count FROM rooms WHERE owner_id = $1', [ownerId]);
      if (result.rows[0].count >= 200) throw new HttpError(409, 'ROOM_LIMIT', 'Batas ruang akun ini sudah tercapai.');
      const id = randomUUID();
      await client.query(
        `INSERT INTO rooms (id, owner_id, name, access, draft) VALUES ($1, $2, '', 'private', $3::jsonb)`,
        [id, ownerId, JSON.stringify(defaultDraft)],
      );
      const room = await getRoom(client, id, ownerId);
      return {room: summary(room, null), draft: room.draft, revision: room.revision};
    });
  }

  async get(ownerId: string, id: string) {
    const room = await getRoom(this.pool, id, ownerId);
    const active = await activeSession(this.pool, id);
    return {room: summary(room, active), draft: room.draft, revision: room.revision};
  }

  async putDraft(ownerId: string, id: string, {revision, ...draft}: DraftInput) {
    return inTransaction(this.pool, async (client) => {
      await lockOwner(client, ownerId);
      const room = await getRoom(client, id, ownerId, true);
      if (canonicalDraft(room.draft) === canonicalDraft(draft)) return {revision: room.revision};
      if (room.revision !== revision) revisionConflict();
      if (draft.collectionId) await getCollection(client, draft.collectionId, ownerId);
      const result = await client.query<{revision: number}>(
        `UPDATE rooms SET draft = $2::jsonb, revision = revision + 1, updated_at = now() WHERE id = $1 RETURNING revision`,
        [id, JSON.stringify(draft)],
      );
      return result.rows[0];
    });
  }

  async save(owner: User, id: string, {revision, hostName, hostAvatar, ...draft}: CompleteInput, open: boolean) {
    return inTransaction(this.pool, async (client) => {
      await lockOwner(client, owner.id);
      const room = await getRoom(client, id, owner.id, true);
      const active = await activeSession(client, id, open);
      if (room.revision !== revision) {
        // A second click with the last revision can safely recover the already-opened session.
        if (open && active && room.saved && room.revision === revision + 1
          && JSON.stringify(cleanDraft(draft).cards) === JSON.stringify(room.draft.cards)
          && room.name === draft.name.trim() && room.access === draft.access
          && room.collection_name === draft.collectionName.trim()) return active;
        revisionConflict();
      }
      const saved = await saveRoom(client, room, owner.id, draft);
      if (open) return active ?? openSession(client, saved, owner, {hostName, hostAvatar});
      return {room: summary(saved, active), draft: saved.draft, revision: saved.revision};
    });
  }

  async reopen(owner: User, id: string): Promise<Active> {
    return inTransaction(this.pool, async (client) => {
      await lockOwner(client, owner.id);
      const room = await getRoom(client, id, owner.id, true);
      if (!room.saved || !room.collection_id) throw new HttpError(409, 'ROOM_DRAFT', 'Simpan ruang terlebih dahulu.');
      const active = await activeSession(client, id, true);
      if (active) return active;
      return openSession(client, room, owner);
    });
  }

  async remove(ownerId: string, id: string): Promise<void> {
    await inTransaction(this.pool, async (client) => {
      await lockOwner(client, ownerId);
      await getRoom(client, id, ownerId, true);
      if (await activeSession(client, id, true)) throw new HttpError(409, 'ACTIVE_ROOM', 'Tutup sesi sebelum menghapus ruang.');
      await client.query('DELETE FROM rooms WHERE id = $1', [id]);
    });
  }

  async eraseAccount(user: User): Promise<string[]> {
    return inTransaction(this.pool, async (client) => {
      await lockOwner(client, user.id);
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1), 404216)', [user.email]);
      const sessions = await client.query<{id: string}>('SELECT id FROM sessions WHERE host_user_id = $1', [user.id]);
      await client.query('DELETE FROM room_reports WHERE reporter_user_id = $1', [user.id]);
      await client.query('DELETE FROM magic_links WHERE email = $1', [user.email]);
      await client.query('DELETE FROM users WHERE id = $1', [user.id]);
      return sessions.rows.map(({id}) => id);
    });
  }
}
