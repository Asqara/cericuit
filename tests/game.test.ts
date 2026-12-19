import assert from 'node:assert/strict'
import test from 'node:test'
import { addSeat, beginTurn, drawCard, initialGame, removeSeats, snapshot } from '../server/game.js'
import type { Card } from '../shared/protocol.js'

function newGame() {
  const game = initialGame({ name: 'Cerita Sore', access: 'private', host: { id: 'user:demo', name: 'Naya', avatar: '🐥' } })
  game.players[0].disconnectAt = null
  return game
}

function guest(game: ReturnType<typeof newGame>, name: string) {
  return addSeat(game, { id: name, identity: `guest:${name}`, name, avatar: '🐱', host: false }, null)
}

const cards: Card[] = [
  { id: 'one', question: 'Apa jajanan favoritmu waktu kecil?' },
  { id: 'two', question: 'Lagu apa yang bikin kamu semangat?' },
  { id: 'three', question: 'Kalau libur besok, mau ke mana?' },
]

test('a new audience can hear the current card again when every original listener leaves', () => {
  const game = newGame()
  const former = guest(game, 'Bima')
  const host = game.players[0]
  beginTurn(game, host)
  const turn = game.turn!
  turn.card = drawCard(game, cards, Date.now())
  turn.phase = 'vote'
  const newcomer = guest(game, 'Ayu')
  assert.deepEqual(turn.eligible, [former.id])
  removeSeats(game, new Set([former.id]))
  const state = snapshot('test', 'playing', game)
  assert.equal(state.activeId, host.id)
  assert.equal(state.turnId, turn.id + 1)
  assert.equal(state.card?.id, turn.card.id)
  assert.equal(state.phase, 'story')
  assert.equal(state.required, 1)
  assert.deepEqual(state.eligible, [newcomer.id])
})

test('reshuffling consumes the whole deck and avoids repeating the boundary card', () => {
  const game = newGame()
  for (let cycle = 0; cycle < 32; cycle++) {
    const previous = game.lastCard
    const draws = cards.map(() => drawCard(game, cards, 123).id)
    assert.equal(new Set(draws).size, cards.length)
    assert.notEqual(draws[0], previous)
  }
})
