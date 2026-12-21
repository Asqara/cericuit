import { randomInt, randomUUID } from 'node:crypto'
import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Pool, PoolClient } from 'pg'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import { avatars, reactions, type Action, type Card, type ClientMessage, type Command, type EndReason,
  type RoomPatch, type RoomState, type ServerMessage, type SessionStatus } from '../shared/protocol.js'
import { GameError, MAX_PLAYERS, RECONNECT_GRACE, addSeat, beginTurn, drawCard, ensurePlayableTurn, expireSeats, normalizeName,
  onlineCount, paused, removeSeats, requiredVotes, snapshot, type Game, type Profile, type Seat } from './game.js'

export interface Identity {
  userId?: string
  guestId?: string
}

interface Options {
  origin: string
  resolveIdentity(request: IncomingMessage): Promise<Identity>
}

interface Session {
  id: string
  room_id: string
  host_user_id: string
  data: Game
  status: SessionStatus
}

interface Member {
  identity: string
  player_id: string
  name: Profile['name']
  avatar: Profile['avatar']
  status: 'member' | 'left' | 'kicked'
}

interface Mutation {
  db: PoolClient
  row: Session
  changed: boolean
  ended: Map<string, EndReason>
  invite?: string
}

interface Peer {
  socket: WebSocket
  sessionId: string
  playerId: string
  hostUserId?: string
  lastSeen: number
  pending: number
  rtt?: number
  rate: { started: number; count: number }
}

interface RecentReactions {
  times: number[]
  ids: Map<string, number>
  discardAt: number
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const packetId = /^[\w:-]{1,64}$/
const codePattern = /^[A-Z0-9]{6,32}$/
const inviteAlphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
const heartbeatMs = 10_000
const authorityPingMs = 30_000
const commandRetention = 2_048
const actions: ReadonlySet<Action> = new Set(['start', 'draw', 'story', 'vote', 'next', 'kick', 'leave', 'rotate', 'close', 'react'])

function decode(raw: RawData): ClientMessage {
  let input: Record<string, unknown>
  try {
    input = JSON.parse(raw.toString()) as Record<string, unknown>
  } catch {
    throw new GameError('invalid_packet', 'Pesan permainan tidak valid.', 400)
  }
  if (input?.type === 'sync') return { type: 'sync' }
  const validId = typeof input?.id === 'string' && packetId.test(input.id)
  if (input?.type === 'ping' && validId && typeof input.sentAt === 'number' && Number.isFinite(input.sentAt)) {
    return { type: 'ping', id: input.id as string, sentAt: input.sentAt }
  }
  if (input?.type === 'command' && validId && Number.isSafeInteger(input.seq) && Number(input.seq) >= 0 &&
    (input.turnId === null || (Number.isSafeInteger(input.turnId) && Number(input.turnId) > 0)) &&
    actions.has(input.action as Action) && (input.target === undefined || (typeof input.target === 'string' && uuid.test(input.target))) &&
    (input.emoji === undefined || reactions.includes(input.emoji as typeof reactions[number]))) {
    return input as unknown as Command
  }
  throw new GameError('invalid_packet', 'Pesan permainan tidak valid.', 400)
}

function diff(before: RoomState, after: RoomState): RoomPatch {
  const fields = Object.keys(after) as (keyof RoomState)[]
  return Object.fromEntries(fields.filter(key => key !== 'sessionId' && key !== 'seq' &&
    JSON.stringify(before[key]) !== JSON.stringify(after[key])).map(key => [key, after[key]])) as RoomPatch
}

function send(socket: WebSocket, packet: ServerMessage | string): void {
  if (socket.readyState !== WebSocket.OPEN) return
  if (socket.bufferedAmount > 65_536) {
    socket.terminate()
    return
  }
  socket.send(typeof packet === 'string' ? packet : JSON.stringify(packet))
}

function end(socket: WebSocket, reason: EndReason): void {
  send(socket, { type: 'ended', reason })
  socket.close(1000, reason)
}

function failure(error: GameError, id?: string, seq?: number): ServerMessage {
  return { type: 'error', code: error.code, message: error.message, ...(id && { id }), ...(seq !== undefined && { seq }) }
}

function report(error: unknown, context: string): void {
  // Avoid including SQL parameters, WebSocket payloads or question text in operational logs.
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  console.error(JSON.stringify({ level: 'error', service: 'realtime', context,
    error: error instanceof Error ? error.name : 'Error', code }))
}

export class Realtime {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false })
  private readonly peers = new Map<string, Map<string, Peer>>()
  private readonly queues = new Map<string, Promise<void>>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly reactionLimits = new Map<string, RecentReactions>()
  private readonly roomState = new Map<string, RoomState>()
  private heartbeat?: ReturnType<typeof setInterval>
  private authorityPing?: ReturnType<typeof setInterval>
  private authority?: PoolClient
  private stopping = false

  constructor(private readonly pool: Pool, private readonly server: Server, private readonly options: Options) {}

  async start(): Promise<void> {
    const authority = await this.pool.connect()
    try {
      // Keep one app instance authoritative for the PostgreSQL database.
      // The lock lives in a transaction that stays open, so a transaction pooler such as
      // PgBouncer keeps one server connection for it and frees the lock when this process ends.
      await authority.query('BEGIN')
      await authority.query('SET LOCAL idle_in_transaction_session_timeout = 0')
      const { rows } = await authority.query<{ locked: boolean }>('SELECT pg_try_advisory_xact_lock(17241230, 1) AS locked')
      if (!rows[0]?.locked) throw new Error('Cericuit already has an active realtime process')
      this.authority = authority
      const lost = (error: unknown) => {
        if (this.stopping) return
        report(error, 'authority-lost')
        this.stopping = true
        this.server.close()
        for (const socket of this.wss.clients) socket.terminate()
        process.exitCode = 1
        // Exit so the supervisor can acquire authority again with a new connection.
        setTimeout(() => process.exit(1), 1000).unref()
      }
      authority.on('error', lost)
      // Networks drop silent connections. A failed ping also ends the transaction that holds the lock.
      let pinging = false
      this.authorityPing = setInterval(() => {
        if (pinging) return
        pinging = true
        authority.query('SELECT 1').then(() => { pinging = false }, lost)
      }, authorityPingMs)
      this.authorityPing.unref()
      // After a process restart, all previously online sockets are gone. Give their seats
      // a fresh 30-second grace period without changing turns or active cards.
      const restored = await this.pool.query<{ id: string; data: Game }>(`
        UPDATE sessions AS s SET data = jsonb_set(
          jsonb_set(s.data, '{players}', (
            SELECT jsonb_agg(CASE WHEN p.value->'disconnectAt' = 'null'::jsonb
              THEN jsonb_set(p.value, '{disconnectAt}', to_jsonb($1::bigint)) ELSE p.value END ORDER BY p.ordinality)
            FROM jsonb_array_elements(s.data->'players') WITH ORDINALITY AS p(value, ordinality)
          )), '{seq}', to_jsonb((s.data->>'seq')::bigint + 1)
        ) WHERE s.status <> 'closed'
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(s.data->'players') AS p(value)
            WHERE p.value->'disconnectAt' = 'null'::jsonb)
        RETURNING id, data`, [Date.now() + RECONNECT_GRACE])
      for (const { id, data } of restored.rows) this.scheduleExpiry(id, data)
      // The previous process may have crashed while every seat was already offline.
      const offline = await this.pool.query<{ id: string; data: Game }>(`
        SELECT id, data FROM sessions WHERE status <> 'closed' AND jsonb_array_length(data->'players') > 0`)
      for (const { id, data } of offline.rows) this.scheduleExpiry(id, data)
      this.server.on('upgrade', this.upgrade)
      this.heartbeat = setInterval(() => this.pulse(), heartbeatMs)
      this.heartbeat.unref()
    } catch (error) {
      clearInterval(this.authorityPing)
      this.authority = undefined
      authority.release(true)
      throw error
    }
  }

  async close(): Promise<void> {
    this.stopping = true
    this.server.off('upgrade', this.upgrade)
    clearInterval(this.heartbeat)
    clearInterval(this.authorityPing)
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    for (const socket of this.wss.clients) socket.terminate()
    this.wss.close()
    // Keep online leases in PostgreSQL so startup can restore their full grace period.
    await Promise.allSettled(this.queues.values())
    this.authority?.release(true)
    this.authority = undefined
  }

  private readonly upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    let url: URL | undefined
    try { url = new URL(request.url ?? '/', this.options.origin) } catch { /* Invalid request target. */ }
    const sessionId = url?.searchParams.get('sessionId')?.toLowerCase()
    if (this.stopping || this.wss.clients.size >= 8192 || url?.pathname !== '/ws' || !sessionId || !uuid.test(sessionId) ||
      request.headers.origin !== this.options.origin) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }
    socket.on('error', () => socket.destroy())
    this.wss.handleUpgrade(request, socket, head, client => {
      void this.accept(client, request, sessionId)
    })
  }

  private async accept(socket: WebSocket, request: IncomingMessage, sessionId: string): Promise<void> {
    let peer: Peer | undefined
    const handshakeDeadline = setTimeout(() => { if (!peer) socket.terminate() }, 5000)
    handshakeDeadline.unref()
    socket.on('error', error => report(error, 'socket'))
    socket.on('pong', stamp => {
      if (!peer) return
      peer.lastSeen = Date.now()
      const rtt = peer.lastSeen - Number(stamp.toString())
      if (rtt >= 0 && rtt <= heartbeatMs) peer.rtt = peer.rtt === undefined ? rtt : (peer.rtt * 0.75 + rtt * 0.25)
    })
    socket.on('close', () => {
      clearTimeout(handshakeDeadline)
      if (peer && !this.stopping) {
        const closed = peer
        void this.enqueue(sessionId, () => this.markOffline(closed)).catch(error => report(error, 'presence-disconnect'))
      }
    })
    socket.on('message', (raw, binary) => {
      if (binary) { socket.close(1003); return }
      if (peer) this.receive(peer, raw)
    })
    try {
      const auth = await this.options.resolveIdentity(request)
      if (socket.readyState !== WebSocket.OPEN || this.stopping) return
      await this.enqueue(sessionId, async () => {
        if (socket.readyState !== WebSocket.OPEN) return
        const connected = await this.transaction(sessionId, async mutation => {
          const { db, row } = mutation
          if (row.status === 'closed') return { ended: 'closed' as const }
          await this.refreshMetadata(mutation)
          const host = auth.userId !== undefined && auth.userId === row.host_user_id
          const identity = host ? `user:${auth.userId}` : auth.guestId ? `guest:${auth.guestId}` : undefined
          if (!identity) throw new GameError('unauthorized', 'Gabung dulu untuk bermain.', 403)
          let seat = row.data.players.find(player => player.identity === identity)
          if (!seat) {
            const member = host ? undefined : (await db.query<Member>(`SELECT identity, player_id, name, avatar, status
              FROM session_members WHERE session_id=$1 AND identity=$2`, [sessionId, identity])).rows[0]
            if (member?.status === 'kicked') return { ended: 'kicked' as const }
            const profile = host && row.data.hostProfile ? { ...row.data.hostProfile, id: randomUUID() }
              : member?.status === 'member'
                ? { identity, id: randomUUID(), name: member.name, avatar: member.avatar, host: false } : null
            if (!profile) throw new GameError('unauthorized', 'Gabung dulu untuk bermain.', 403)
            this.assertCapacity(row.data, host)
            seat = addSeat(row.data, profile, null)
            if (host) row.data.hostProfile = profile
            else await db.query('UPDATE session_members SET player_id=$3 WHERE session_id=$1 AND identity=$2',
              [sessionId, identity, profile.id])
            mutation.changed = true
          } else if (seat.disconnectAt !== null) {
            seat.disconnectAt = null
            mutation.changed = true
          }
          if (mutation.changed && row.status === 'playing') ensurePlayableTurn(row.data)
          const invite = host ? await this.currentInvite(db, sessionId) : undefined
          return { seat, state: snapshot(sessionId, row.status, row.data), hostUserId: host ? auth.userId : undefined, invite }
        })
        if (connected.value.ended) { end(socket, connected.value.ended); return }
        const { seat, state, invite, hostUserId } = connected.value
        const room = this.peers.get(sessionId) ?? new Map<string, Peer>()
        const previous = room.get(seat.id)
        peer = { socket, sessionId, playerId: seat.id, hostUserId, lastSeen: Date.now(), pending: 0, rate: { started: Date.now(), count: 0 } }
        room.set(seat.id, peer)
        this.peers.set(sessionId, room)
        this.roomState.set(sessionId, { ...state, seq: connected.seq })
        previous?.socket.close(4001, 'Sesi dibuka di tab lain')
        if (socket.readyState !== WebSocket.OPEN) { await this.markOffline(peer); return }
        clearTimeout(handshakeDeadline)
        send(socket, { type: 'state', state: { ...state, seq: connected.seq }, me: seat.id, serverAt: Date.now(), ...(invite && { invite }) })
        socket.ping(String(Date.now()))
      })
    } catch (error) {
      if (error instanceof GameError) {
        send(socket, failure(error))
        socket.close(1008)
      } else {
        report(error, 'connect')
        socket.close(1011)
      }
    }
  }

  async join(codeInput: string, identity: Identity, profile: Profile): Promise<{ sessionId: string; playerId: string }> {
    const code = codeInput.trim().toUpperCase()
    if (!codePattern.test(code)) throw new GameError('invite_not_found', 'Kode ruang tidak ditemukan.', 404)
    const { rows } = await this.pool.query<{ session_id: string }>('SELECT session_id FROM invite_codes WHERE code=$1', [code])
    const sessionId = rows[0]?.session_id
    if (!sessionId) throw new GameError('invite_not_found', 'Kode ruang tidak ditemukan.', 404)
    const name = profile.name.trim().replace(/\s+/gu, ' ')
    if (Array.from(name).length < 2 || Array.from(name).length > 24 || !avatars.includes(profile.avatar)) {
      throw new GameError('invalid_profile', 'Pilih nama 2–24 karakter dan satu avatar.', 400)
    }
    return this.enqueue(sessionId, async () => {
      const { value } = await this.transaction(sessionId, async mutation => {
        const { db, row } = mutation
        if (row.status === 'closed') throw new GameError('session_closed', 'Sesi sudah selesai', 410)
        if (code !== await this.currentInvite(db, sessionId)) throw new GameError('invite_revoked', 'Undangan sudah diganti. Minta kode baru ke host.', 410)
        if (identity.userId && identity.userId === row.host_user_id && row.data.hostProfile) {
          return { sessionId, playerId: row.data.hostProfile.id }
        }
        if (!identity.guestId) throw new GameError('unauthorized', 'Identitas tamu diperlukan.', 403)
        const guest = `guest:${identity.guestId}`
        const seat = row.data.players.find(player => player.identity === guest)
        if (seat) return { sessionId, playerId: seat.id }
        this.assertCapacity(row.data, false)
        if (row.data.hostProfile && normalizeName(row.data.hostProfile.name) === normalizeName(name)) {
          throw new GameError('name_taken', 'Nama itu sudah dipakai. Pilih nama lain, ya.')
        }
        const { rows } = await db.query<Member>('SELECT identity, player_id, name, avatar, status FROM session_members WHERE session_id=$1 AND identity=$2',
          [sessionId, guest])
        if (rows[0]?.status === 'kicked') throw new GameError('kicked', 'Akses ke ruang ini dicabut oleh host.', 403)
        const playerId = randomUUID()
        // The seat and its recovery credential commit together.
        addSeat(row.data, { id: playerId, identity: guest, name, avatar: profile.avatar, host: false }, Date.now() + RECONNECT_GRACE)
        await db.query(`INSERT INTO session_members (session_id, identity, player_id, name, avatar, status)
          VALUES ($1,$2,$3,$4,$5,'member') ON CONFLICT (session_id, identity) DO UPDATE SET
          player_id=excluded.player_id, name=excluded.name, avatar=excluded.avatar, status=excluded.status`, [sessionId, guest, playerId, name, profile.avatar])
        mutation.changed = true
        return { sessionId, playerId }
      })
      return value
    })
  }

  async refreshRoomMetadata(sessionId: string): Promise<void> {
    await this.enqueue(sessionId, () => this.transaction(sessionId, mutation => this.refreshMetadata(mutation)))
  }

  private async refreshMetadata(mutation: Mutation): Promise<void> {
    const { db, row } = mutation
    if (row.status === 'closed') return
    const { rows } = await db.query<{ name: string; access: Game['access'] }>('SELECT name, access FROM rooms WHERE id=$1', [row.room_id])
    const room = rows[0]
    if (!room || (room.name === row.data.name && room.access === row.data.access)) return
    row.data.name = room.name
    row.data.access = room.access
    mutation.changed = true
  }

  disconnectAccount(userId: string): void {
    for (const peers of this.peers.values()) {
      for (const peer of peers.values()) if (peer.hostUserId === userId) peer.socket.close(4003, 'Masuk lagi untuk melanjutkan')
    }
  }

  accountDeleted(userId: string, sessionIds: string[]): void {
    for (const sessionId of sessionIds) {
      for (const peer of this.peers.get(sessionId)?.values() ?? []) end(peer.socket, 'closed')
      this.peers.delete(sessionId)
      this.roomState.delete(sessionId)
      clearTimeout(this.timers.get(sessionId))
      this.timers.delete(sessionId)
    }
    this.disconnectAccount(userId)
  }

  async deleteGuest(guestId: string): Promise<void> {
    const identity = `guest:${guestId}`
    const { rows } = await this.pool.query<{ session_id: string }>('SELECT session_id FROM session_members WHERE identity=$1', [identity])
    for (const { session_id: sessionId } of rows) {
      await this.enqueue(sessionId, async () => {
        try {
          await this.transaction(sessionId, async mutation => {
            const { db, row } = mutation
            const deleted = await db.query<{ player_id: string }>('DELETE FROM session_members WHERE session_id=$1 AND identity=$2 RETURNING player_id', [sessionId, identity])
            const playerId = deleted.rows[0]?.player_id
            if (!playerId) return
            await db.query('DELETE FROM session_commands WHERE session_id=$1 AND actor_id=$2', [sessionId, playerId])
            if (row.data.players.some(player => player.id === playerId)) {
              removeSeats(row.data, new Set([playerId]))
              mutation.ended.set(playerId, 'left')
              mutation.changed = true
            }
          })
        } catch (error) {
          if (!(error instanceof GameError && error.code === 'session_not_found')) throw error
        }
      })
    }
  }

  private assertCapacity(game: Game, host: boolean): void {
    // The host counts as one of the fifteen seats even if its grace period expires.
    if (!host && game.players.filter(player => !player.host).length >= MAX_PLAYERS - 1) {
      throw new GameError('room_full', 'Semua kursi terisi')
    }
  }

  private async currentInvite(db: PoolClient, sessionId: string): Promise<string | undefined> {
    const result = await db.query<{ code: string }>('SELECT code FROM invite_codes WHERE session_id=$1 AND revoked_at IS NULL', [sessionId])
    return result.rows[0]?.code
  }

  private enqueue<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(sessionId) ?? Promise.resolve()
    const current = previous.then(task)
    const settled = current.then(() => undefined, () => undefined)
    this.queues.set(sessionId, settled)
    void settled.then(() => { if (this.queues.get(sessionId) === settled) this.queues.delete(sessionId) })
    return current
  }

  private async transaction<T>(sessionId: string, transition: (mutation: Mutation) => Promise<T>,
    beforePublish?: (seq: number) => void): Promise<{ value: T; seq: number }> {
    if (this.stopping) throw new Error('Realtime is draining')
    const db = await this.pool.connect()
    let outcome: { value: T } | { error: GameError }
    let before: RoomState | undefined
    let mutation: Mutation
    try {
      await db.query('BEGIN')
      const { rows } = await db.query<Session>('SELECT id, room_id, host_user_id, data, status FROM sessions WHERE id=$1 FOR UPDATE', [sessionId])
      const row = rows[0]
      if (!row) throw new GameError('session_not_found', 'Sesi tidak ditemukan.', 404)
      if (row.status !== 'closed') before = snapshot(sessionId, row.status, row.data)
      mutation = { db, row, changed: row.status !== 'closed' && expireSeats(row.data, Date.now()), ended: new Map() }
      try {
        outcome = { value: await transition(mutation) }
      } catch (error) {
        if (!(error instanceof GameError)) throw error
        outcome = { error }
      }
      if (mutation.changed) {
        row.data.seq++
        await db.query(`UPDATE sessions SET data=$2, status=$3, closed_at=CASE WHEN $3='closed' THEN now() ELSE closed_at END WHERE id=$1`,
          [sessionId, JSON.stringify(row.data), row.status])
      }
      await db.query('COMMIT')
    } catch (error) {
      await db.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      db.release()
    }
    if (!('error' in outcome)) beforePublish?.(mutation.row.data.seq)
    this.publish(before, mutation)
    if ('error' in outcome) throw outcome.error
    return { value: outcome.value, seq: mutation.row.data.seq }
  }

  private publish(before: RoomState | undefined, mutation: Mutation): void {
    const { row: { id, data, status }, changed, ended, invite } = mutation
    if (status === 'closed') {
      for (const peer of this.peers.get(id)?.values() ?? []) end(peer.socket, 'closed')
      this.peers.delete(id)
      this.roomState.delete(id)
      clearTimeout(this.timers.get(id))
      this.timers.delete(id)
      return
    }
    this.scheduleExpiry(id, data)
    const peers = this.peers.get(id)
    if (!peers?.size || !before || !changed) return
    for (const [playerId, reason] of ended) {
      const peer = peers.get(playerId)
      if (peer) end(peer.socket, reason)
      peers.delete(playerId)
    }
    const after = snapshot(id, status, data)
    const packet = JSON.stringify({ type: 'patch', seq: after.seq, changes: diff(before, after) } satisfies ServerMessage)
    for (const peer of peers.values()) {
      send(peer.socket, packet)
      if (invite && peer.hostUserId) send(peer.socket, { type: 'invite', code: invite })
    }
    if (peers.size) this.roomState.set(id, after)
    else {
      this.peers.delete(id)
      this.roomState.delete(id)
    }
  }

  private scheduleExpiry(sessionId: string, game: Game): void {
    clearTimeout(this.timers.get(sessionId))
    this.timers.delete(sessionId)
    if (this.stopping) return
    const deadline = Math.min(...game.players.map(player => player.disconnectAt ?? Infinity))
    if (!Number.isFinite(deadline)) return
    const timer = setTimeout(() => {
      this.timers.delete(sessionId)
      void this.enqueue(sessionId, () => this.transaction(sessionId, async () => undefined)).catch(error => {
        if (error instanceof GameError && error.code === 'session_not_found') return
        report(error, 'presence-expiry')
        if (!this.stopping && !this.timers.has(sessionId)) {
          const retry = setTimeout(() => this.scheduleExpiry(sessionId, game), 1000)
          retry.unref()
          this.timers.set(sessionId, retry)
        }
      })
    }, Math.max(1, deadline - Date.now()))
    timer.unref()
    this.timers.set(sessionId, timer)
  }

  private async markOffline(peer: Peer): Promise<void> {
    const { sessionId, playerId } = peer
    const peers = this.peers.get(sessionId)
    if (this.stopping || peers?.get(playerId) !== peer) return
    peers.delete(playerId)
    if (!peers.size) {
      this.peers.delete(sessionId)
      this.roomState.delete(sessionId)
    }
    const deadline = Date.now() + RECONNECT_GRACE
    try {
      await this.setOffline(sessionId, playerId, deadline)
    } catch (error) {
      if (error instanceof GameError && error.code === 'session_not_found') return
      // Retry a transient database failure only if the socket has not recovered.
      const retry = setTimeout(() => {
        void this.enqueue(sessionId, async () => {
          if (!this.stopping && !this.peers.get(sessionId)?.has(playerId)) await this.setOffline(sessionId, playerId, deadline)
        }).catch(failure => report(failure, 'presence-retry'))
      }, 1000)
      retry.unref()
      throw error
    }
  }

  private async setOffline(sessionId: string, playerId: string, deadline: number): Promise<void> {
    await this.transaction(sessionId, async mutation => {
      if (mutation.row.status === 'closed') return
      const seat = mutation.row.data.players.find(player => player.id === playerId)
      if (seat?.disconnectAt === null) {
        seat.disconnectAt = deadline
        mutation.changed = true
      }
    })
  }

  private pulse(): void {
    const now = Date.now()
    for (const peers of this.peers.values()) {
      for (const peer of peers.values()) {
        if (now - peer.lastSeen > heartbeatMs * 2.5) peer.socket.terminate()
        else if (peer.socket.readyState === WebSocket.OPEN) peer.socket.ping(String(now))
      }
    }
    for (const [key, limit] of this.reactionLimits) if (limit.discardAt <= now) this.reactionLimits.delete(key)
  }

  private receive(peer: Peer, raw: RawData): void {
    if (this.peers.get(peer.sessionId)?.get(peer.playerId) !== peer || this.stopping) return
    const now = Date.now()
    peer.lastSeen = now
    if (now - peer.rate.started >= 1000) peer.rate = { started: now, count: 0 }
    if (++peer.rate.count > 40) { peer.socket.close(1008, 'Terlalu banyak pesan'); return }
    let packet: ClientMessage
    try {
      packet = decode(raw)
    } catch (error) {
      if (error instanceof GameError) send(peer.socket, failure(error))
      return
    }
    if (packet.type === 'ping') {
      send(peer.socket, { type: 'pong', id: packet.id, sentAt: packet.sentAt, serverAt: now })
      return
    }
    if (packet.type === 'command' && packet.action === 'react') {
      this.react(peer, packet, now)
      return
    }
    if (peer.pending >= 8) { peer.socket.close(1013, 'Coba lagi sebentar'); return }
    peer.pending++
    void this.enqueue(peer.sessionId, async () => {
      if (this.peers.get(peer.sessionId)?.get(peer.playerId) !== peer) return
      if (packet.type === 'sync') await this.sync(peer)
      else await this.command(peer, packet)
    }).catch(error => {
      if (!(error instanceof GameError)) report(error, 'command')
      const friendly = error instanceof GameError ? error : new GameError('server_error', 'Ada gangguan. Coba lagi sebentar.', 500)
      send(peer.socket, failure(friendly, packet.type === 'command' ? packet.id : undefined, this.roomState.get(peer.sessionId)?.seq))
    }).finally(() => { peer.pending-- })
  }

  private react(peer: Peer, packet: Command, now: number): void {
    const state = this.roomState.get(peer.sessionId)
    if (!packet.emoji || !state || state.status !== 'playing' || packet.seq > state.seq || packet.turnId !== state.turnId) {
      send(peer.socket, failure(new GameError('invalid_action', 'Reaksi belum tersedia.'), packet.id, state?.seq))
      return
    }
    const key = `${peer.sessionId}/${peer.playerId}`
    const limit = this.reactionLimits.get(key) ?? { times: [], ids: new Map(), discardAt: 0 }
    for (const [id, expires] of limit.ids) if (expires <= now) limit.ids.delete(id)
    if (limit.ids.has(packet.id)) { send(peer.socket, { type: 'ack', id: packet.id, seq: state.seq }); return }
    limit.times = limit.times.filter(time => now - time < 1000)
    if (limit.times.length >= 3) {
      send(peer.socket, failure(new GameError('reaction_rate', 'Tunggu sebentar sebelum bereaksi lagi.', 429), packet.id, state.seq))
      return
    }
    limit.times.push(now)
    limit.ids.set(packet.id, now + 60_000)
    limit.discardAt = now + 60_000
    this.reactionLimits.set(key, limit)
    const message = JSON.stringify({ type: 'reaction', emoji: packet.emoji, playerId: peer.playerId } satisfies ServerMessage)
    for (const recipient of this.peers.get(peer.sessionId)?.values() ?? []) send(recipient.socket, message)
    send(peer.socket, { type: 'ack', id: packet.id, seq: state.seq })
  }

  private async sync(peer: Peer): Promise<void> {
    const { value, seq } = await this.transaction(peer.sessionId, async mutation => {
      const { db, row } = mutation
      if (row.status === 'closed') return null
      await this.refreshMetadata(mutation)
      const seat = row.data.players.find(player => player.id === peer.playerId)
      if (!seat || seat.disconnectAt !== null) throw new GameError('unauthorized', 'Kursi sudah tidak aktif.', 403)
      return { state: snapshot(row.id, row.status, row.data), invite: seat.host ? await this.currentInvite(db, row.id) : undefined }
    })
    if (!value) { end(peer.socket, 'closed'); return }
    send(peer.socket, { type: 'state', state: { ...value.state, seq }, me: peer.playerId, serverAt: Date.now(),
      ...(value.invite && { invite: value.invite }) })
  }

  private async command(peer: Peer, packet: Command): Promise<void> {
    const terminal = packet.action === 'close' || packet.action === 'leave'
    const acknowledge = (seq: number) => send(peer.socket, { type: 'ack', id: packet.id, seq })
    const { seq } = await this.transaction(peer.sessionId, async mutation => {
      const { db, row } = mutation
      if (row.status === 'closed') return
      const actor = row.data.players.find(player => player.id === peer.playerId)
      if (!actor || actor.disconnectAt !== null) throw new GameError('unauthorized', 'Kursi sudah tidak aktif.', 403)
      const processed = await db.query('SELECT 1 FROM session_commands WHERE session_id=$1 AND actor_id=$2 AND command_id=$3',
        [row.id, actor.id, packet.id])
      if (processed.rowCount) return
      // Allow overlapping votes for the same turn. Their unique actor and phase are checked below.
      if (packet.seq > row.data.seq || (packet.action !== 'vote' && packet.seq !== row.data.seq) ||
        packet.turnId !== (row.data.turn?.id ?? null)) {
        throw new GameError('stale_state', 'Keadaan ruang sudah berubah. Coba lagi.')
      }
      await this.applyCommand(mutation, actor, packet)
      mutation.changed = true
      if ((row.status as SessionStatus) !== 'closed') {
        const receiptSeq = row.data.seq + 1
        await db.query('INSERT INTO session_commands (session_id, actor_id, command_id, seq) VALUES ($1,$2,$3,$4)',
          [row.id, actor.id, packet.id, receiptSeq])
        if (receiptSeq % 128 === 0) {
          await db.query('DELETE FROM session_commands WHERE session_id=$1 AND seq < $2', [row.id, receiptSeq - commandRetention])
        }
      }
    }, terminal ? acknowledge : undefined)
    if (!terminal) acknowledge(seq)
  }

  private async applyCommand(mutation: Mutation, actor: Seat, packet: Command): Promise<void> {
    const { db, row } = mutation
    const game = row.data
    const action = packet.action
    if (action === 'start' || action === 'kick' || action === 'rotate' || action === 'close') {
      if (!actor.host) throw new GameError('host_only', 'Aksi ini hanya tersedia untuk host.', 403)
      if (action === 'start') {
        if (row.status !== 'lobby') throw new GameError('already_started', 'Permainan sudah dimulai.')
        if (onlineCount(game) < 2) throw new GameError('not_enough_players', 'Butuh dua pemain terhubung untuk mulai.')
        const { rows } = await db.query<{ cards: Card[]; name: string; access: Game['access'] }>(`
          SELECT v.cards, r.name, r.access FROM rooms r JOIN collections c ON c.id=r.collection_id
          JOIN collection_versions v ON v.collection_id=c.id AND v.version=c.version WHERE r.id=$1`, [row.room_id])
        const latest = rows[0]
        if (!latest?.cards.length) throw new GameError('no_cards', 'Koleksi belum punya pertanyaan yang valid.')
        await db.query('INSERT INTO session_decks (session_id, cards) VALUES ($1,$2)', [row.id, JSON.stringify(latest.cards)])
        game.name = latest.name
        game.access = latest.access
        game.deck = []
        game.lastCard = null
        beginTurn(game, game.players[0])
        row.status = 'playing'
        return
      }
      if (action === 'rotate') {
        await db.query('UPDATE invite_codes SET revoked_at=now() WHERE session_id=$1 AND revoked_at IS NULL', [row.id])
        for (let attempt = 0; attempt < 5; attempt++) {
          const code = Array.from({ length: 8 }, () => inviteAlphabet[randomInt(inviteAlphabet.length)]).join('')
          const inserted = await db.query('INSERT INTO invite_codes (session_id, code) VALUES ($1,$2) ON CONFLICT DO NOTHING', [row.id, code])
          if (inserted.rowCount) { mutation.invite = code; return }
        }
        throw new Error('Unable to allocate unique invite code')
      }
      if (action === 'close') {
        await db.query('UPDATE invite_codes SET revoked_at=now() WHERE session_id=$1 AND revoked_at IS NULL', [row.id])
        await db.query('DELETE FROM session_members WHERE session_id=$1', [row.id])
        await db.query('DELETE FROM session_commands WHERE session_id=$1', [row.id])
        row.status = 'closed'
        game.players = []
        game.hostProfile = null
        game.turn = null
        await db.query('DELETE FROM session_decks WHERE session_id=$1', [row.id])
        game.deck = []
        game.lastCard = null
        return
      }
      const target = game.players.find(player => player.id === packet.target && !player.host)
      if (!target) throw new GameError('player_not_found', 'Pemain sudah keluar dari ruang.', 404)
      await db.query("UPDATE session_members SET status='kicked' WHERE session_id=$1 AND identity=$2", [row.id, target.identity])
      removeSeats(game, new Set([target.id]))
      mutation.ended.set(target.id, 'kicked')
      return
    }
    if (action === 'leave') {
      if (actor.host) throw new GameError('host_leave', 'Tutup ruang untuk mengakhiri sesi sebagai host.')
      await db.query("UPDATE session_members SET status='left' WHERE session_id=$1 AND identity=$2", [row.id, actor.identity])
      removeSeats(game, new Set([actor.id]))
      mutation.ended.set(actor.id, 'left')
      return
    }
    const turn = game.turn
    if (row.status !== 'playing' || !turn) throw new GameError('not_playing', 'Permainan belum dimulai.')
    if (paused(game)) throw new GameError('paused', 'Permainan sedang dijeda. Tunggu pemain terhubung kembali.')
    if (action === 'vote') {
      if (turn.phase !== 'vote') throw new GameError('vote_closed', 'Persetujuan belum terbuka untuk giliran ini.')
      if (actor.id === turn.activeId || !turn.eligible.includes(actor.id)) {
        throw new GameError('cannot_vote', 'Kamu bisa memberi persetujuan sebagai pendengar yang mengikuti giliran ini.', 403)
      }
      if (turn.votes.includes(actor.id)) throw new GameError('duplicate_vote', 'Persetujuanmu sudah tercatat.')
      turn.votes.push(actor.id)
      return
    }
    if (actor.id !== turn.activeId) throw new GameError('not_your_turn', 'Sekarang giliran pemain lain.', 403)
    if (action === 'draw' && turn.phase === 'draw') {
      const rtts = Array.from(this.peers.get(row.id)?.values() ?? [], player => player.rtt ?? 0).sort((a, b) => a - b)
      const rtt = rtts[Math.max(0, Math.ceil(rtts.length * 0.95) - 1)] ?? 0
      const lead = Math.round(Math.min(300, Math.max(180, 100 + rtt * 0.75)))
      const { rows } = await db.query<{ cards: Card[] }>('SELECT cards FROM session_decks WHERE session_id=$1', [row.id])
      turn.card = drawCard(game, rows[0]?.cards ?? [], Date.now() + lead)
      turn.phase = 'story'
      return
    }
    if (action === 'story' && turn.phase === 'story' && turn.card) {
      if (Date.now() < turn.card.startAt + turn.card.duration) {
        throw new GameError('animation_active', 'Tunggu kartu terbuka sebelum meminta persetujuan.')
      }
      turn.phase = 'vote'
      return
    }
    if (action === 'next' && turn.phase === 'vote' && turn.votes.length >= requiredVotes(turn)) {
      beginTurn(game, game.players.find(player => player.order > actor.order) ?? game.players[0])
      return
    }
    throw new GameError('invalid_action', 'Aksi ini belum tersedia untuk giliran ini.')
  }
}
