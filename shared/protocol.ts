export const avatars = ['🐥', '🐱', '🐰', '🐻', '🦊', '🐼', '🐸', '🐨'] as const
export const reactions = ['💗', '😂', '🥹', '👏', '😮'] as const

export type Avatar = (typeof avatars)[number]
export type Reaction = (typeof reactions)[number]
export type Access = 'public' | 'private'
export type Phase = 'draw' | 'story' | 'vote' | 'ready'
export type PauseReason = 'host' | 'active' | 'players'
export type SessionStatus = 'lobby' | 'playing' | 'closed'

export interface Card {
  id: string
  question: string
  category?: string
}

export interface RevealedCard extends Card {
  startAt: number
  duration: number
}

export interface Player {
  id: string
  name: string
  avatar: Avatar
  host: boolean
  connected: boolean
}

export interface RoomState {
  sessionId: string
  seq: number
  name: string
  access: Access
  status: Exclude<SessionStatus, 'closed'>
  phase: Phase | null
  paused: PauseReason | null
  players: Player[]
  activeId: string | null
  nextId: string | null
  turnId: number | null
  card: RevealedCard | null
  votes: string[]
  eligible: string[]
  required: number
  canStart: boolean
}

export type RoomPatch = Partial<Omit<RoomState, 'seq' | 'sessionId'>>
export type Action = 'start' | 'draw' | 'story' | 'vote' | 'next' | 'kick' | 'leave' | 'rotate' | 'close' | 'react'

export interface Command {
  type: 'command'
  id: string
  seq: number
  turnId: number | null
  action: Action
  target?: string
  emoji?: Reaction
}

export type ClientMessage = Command
  | { type: 'sync' }
  | { type: 'ping'; id: string; sentAt: number }

export type EndReason = 'closed' | 'kicked' | 'left'
export type ServerMessage =
  | { type: 'state'; state: RoomState; me: string; serverAt: number; invite?: string }
  | { type: 'patch'; seq: number; changes: RoomPatch }
  | { type: 'ack'; id: string; seq: number }
  | { type: 'error'; id?: string; code: string; message: string; seq?: number }
  | { type: 'pong'; id: string; sentAt: number; serverAt: number }
  | { type: 'reaction'; emoji: Reaction; playerId: string }
  | { type: 'invite'; code: string }
  | { type: 'ended'; reason: EndReason }
