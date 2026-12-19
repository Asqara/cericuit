import { randomInt, randomUUID } from 'node:crypto'
import type { Access, Avatar, Card, PauseReason, RevealedCard, RoomState, SessionStatus } from '../shared/protocol.js'

export const MAX_PLAYERS = 15
export const RECONNECT_GRACE = 30_000
export const DRAW_DURATION = 1_100

export class GameError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) {
    super(message)
    this.name = 'GameError'
  }
}

export interface Profile {
  name: string
  avatar: Avatar
}

export interface Seat extends Profile {
  id: string
  identity: string
  host: boolean
  order: number
  disconnectAt: number | null
}

export type SeatProfile = Omit<Seat, 'order' | 'disconnectAt'>

export interface Turn {
  id: number
  activeId: string
  eligible: string[]
  votes: string[]
  phase: 'draw' | 'story' | 'vote'
  card: RevealedCard | null
}

export interface Game {
  name: string
  access: Access
  seq: number
  nextOrder: number
  hostProfile: SeatProfile | null
  turnSerial: number
  players: Seat[]
  turn: Turn | null
  deck: string[]
  lastCard: string | null
}

export function initialGame(input: {
  name: string
  access: Access
  host: Profile & { id: string }
}): Game {
  const hostProfile = { id: randomUUID(), identity: input.host.id, name: input.host.name, avatar: input.host.avatar, host: true }
  return {
    name: input.name,
    access: input.access,
    seq: 0,
    nextOrder: 2,
    hostProfile,
    turnSerial: 0,
    players: [{ ...hostProfile, order: 1, disconnectAt: Date.now() + RECONNECT_GRACE }],
    turn: null,
    deck: [],
    lastCard: null,
  }
}

export function addSeat(game: Game, seat: SeatProfile, disconnectAt: number | null): Seat {
  if (game.players.length >= MAX_PLAYERS) throw new GameError('room_full', 'Semua kursi terisi')
  if (game.players.some(player => normalizeName(player.name) === normalizeName(seat.name))) {
    throw new GameError('name_taken', 'Nama itu sudah dipakai. Pilih nama lain, ya.')
  }
  const newSeat = { ...seat, order: game.nextOrder++, disconnectAt }
  game.players.push(newSeat)
  return newSeat
}

export function normalizeName(name: string): string {
  return name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('id')
}

export function beginTurn(game: Game, seat?: Seat): void {
  game.turn = seat ? {
    id: ++game.turnSerial,
    activeId: seat.id,
    eligible: game.players.filter(player => player.id !== seat.id).map(player => player.id),
    votes: [],
    phase: 'draw',
    card: null,
  } : null
}

function successor(game: Game, order: number): Seat | undefined {
  return game.players.find(player => player.order > order) ?? game.players[0]
}

export function removeSeats(game: Game, ids: ReadonlySet<string>): void {
  const oldActive = game.players.find(player => player.id === game.turn?.activeId)
  game.players = game.players.filter(player => !ids.has(player.id))
  if (!game.turn) return
  if (oldActive && ids.has(oldActive.id)) {
    beginTurn(game, successor(game, oldActive.order))
  } else {
    game.turn.eligible = game.turn.eligible.filter(id => !ids.has(id))
    game.turn.votes = game.turn.votes.filter(id => !ids.has(id))
  }
  ensurePlayableTurn(game)
}

export function expireSeats(game: Game, now: number): boolean {
  const expired = game.players.filter(player => player.disconnectAt !== null && player.disconnectAt <= now)
  if (!expired.length) return false
  removeSeats(game, new Set(expired.map(player => player.id)))
  return true
}

export function requiredVotes(turn: Turn): number {
  return Math.ceil((turn.eligible.length + 1) / 2)
}

export function onlineCount(game: Game): number {
  return game.players.reduce((count, player) => count + Number(player.disconnectAt === null), 0)
}

export function ensurePlayableTurn(game: Game): void {
  if (onlineCount(game) < 2) return
  if (!game.turn) {
    beginTurn(game, game.players[0])
    return
  }
  if (game.turn.eligible.length) return
  const active = game.players.find(player => player.id === game.turn?.activeId)
  if (!active) return
  if (game.turn.phase === 'draw') {
    // A lone narrator could not play yet. Open its waiting turn to the new audience.
    game.turn.eligible = game.players.filter(player => player.id !== active.id).map(player => player.id)
    return
  }
  // If all prior listeners left after the draw, reopen the same story for the new audience.
  const card = game.turn.card
  beginTurn(game, active)
  if (game.turn && card) {
    game.turn.card = card
    game.turn.phase = 'story'
  }
}

export function paused(game: Game): PauseReason | null {
  if (!game.players.some(player => player.host && player.disconnectAt === null)) return 'host'
  const active = game.players.find(player => player.id === game.turn?.activeId)
  if (active && active.disconnectAt !== null) return 'active'
  if (onlineCount(game) < 2) return 'players'
  return null
}

export function drawCard(game: Game, cards: Card[], startAt: number): RevealedCard {
  if (!game.deck.length) {
    game.deck = cards.map(card => card.id)
    for (let i = game.deck.length - 1; i > 0; i--) {
      const j = randomInt(i + 1)
      ;[game.deck[i], game.deck[j]] = [game.deck[j], game.deck[i]]
    }
    if (game.deck.length > 1 && game.deck.at(-1) === game.lastCard) {
      const j = randomInt(game.deck.length - 1)
      const end = game.deck.length - 1
      ;[game.deck[j], game.deck[end]] = [game.deck[end], game.deck[j]]
    }
  }
  const nextId = game.deck.pop()
  const card = cards.find(item => item.id === nextId)
  if (!card) throw new GameError('no_cards', 'Koleksi belum punya pertanyaan yang valid.')
  game.lastCard = card.id
  return { ...card, startAt, duration: DRAW_DURATION }
}

export function snapshot(sessionId: string, status: Exclude<SessionStatus, 'closed'>, game: Game): RoomState {
  const turn = game.turn
  const active = game.players.find(player => player.id === turn?.activeId)
  const next = game.players.length > 1 && active ? successor(game, active.order) : undefined
  const required = turn ? requiredVotes(turn) : 0
  return {
    sessionId,
    seq: game.seq,
    name: game.name,
    access: game.access,
    status,
    phase: turn?.phase === 'vote' && turn.votes.length >= required ? 'ready' : turn?.phase ?? null,
    paused: status === 'playing' ? paused(game) : null,
    players: game.players.map(({ id, name, avatar, host, disconnectAt }) => ({
      id, name, avatar, host, connected: disconnectAt === null,
    })),
    activeId: turn?.activeId ?? null,
    nextId: next?.id ?? null,
    turnId: turn?.id ?? null,
    card: turn?.card ?? null,
    votes: Array.from(turn?.votes ?? []),
    eligible: Array.from(turn?.eligible ?? []),
    required,
    canStart: status === 'lobby' && onlineCount(game) >= 2 && game.players.some(player => player.host && player.disconnectAt === null),
  }
}
