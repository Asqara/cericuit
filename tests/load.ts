import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {performance} from 'node:perf_hooks';
import {createRoom, fixture, Http, joinRoom, percentile, PlayerSocket} from './harness.js';

const turns = Number(process.env.QA_TURNS ?? 1000);
const minimumMs = Number(process.env.QA_DURATION_MS ?? 3_600_000);
assert(Number.isSafeInteger(turns) && turns >= 1, 'QA_TURNS must be a positive integer.');
assert(Number.isSafeInteger(minimumMs) && minimumMs >= 0, 'QA_DURATION_MS must be zero or a positive integer.');
const fixtureStarted = await fixture();
const {origin} = fixtureStarted;
const players: PlayerSocket[] = [];
const rtts: number[] = [];
const taps: number[] = [];
const skews: number[] = [];
let completed = 0;
const began = Date.now();

try {
  const {client: owner} = await fixtureStarted.signIn('soak@cericuit.example');
  const session = await createRoom(owner, 'Uji Ketahanan');
  const host = new PlayerSocket(owner, session.id);
  players.push(host);
  await host.connect();
  // Concurrent joins intentionally exercise the seat allocator.
  const clients = await Promise.all(Array.from({length: 14}, (_, i) => joinRoom(origin, session.code, 'Pemain ' + (i + 1))));
  for (const [index, client] of clients.entries()) players.push(new PlayerSocket(client, session.id, origin, (index - 7) * 70));
  await Promise.all(players.slice(1).map(player => player.connect()));
  const excess = await new Http(origin).request('/api/invites/' + session.code + '/join', 'POST', {name: 'Pemain ke-16', avatar: '🐥'});
  assert.equal(excess.status, 409, await excess.text());
  await host.wait(() => host.state.players.filter(player => player.connected).length === 15);
  await host.ack('start');
  await Promise.all(players.map(player => player.wait(() => player.state.status === 'playing')));
  const ordered = host.state.players.map(player => player.id);
  const clientById = new Map(players.map(player => [player.me, player]));
  assert.equal(ordered.length, 15);
  const first = ordered.indexOf(host.state.activeId!);
  assert.equal(first, 0);
  const started = performance.now();
  for (let i = 0; i < turns; i++) {
    if (i % 10 === 0) rtts.push(...await Promise.all(players.map(player => player.ping())));
    const activeId: string = ordered[(first + i) % ordered.length];
    const speaker = clientById.get(activeId)!;
    const turn = speaker.state.turnId!;
    assert.equal(speaker.state.activeId, activeId, 'Urutan pemain bergeser');
    const tapAt = Date.now();
    const draw = randomUUID();
    await speaker.ack('draw', {id: draw});
    if (i % 25 === 0) {
      await speaker.ack('draw', {id: draw});
      const rejected = await speaker.command('draw');
      assert.equal(rejected.type, 'error');
    }
    const cards = await Promise.all(players.map(player => player.wait(() => player.state.turnId === turn ? player.state.card : null)));
    assert(cards.every(card => card && card.id === cards[0]?.id && card.startAt === cards[0]?.startAt && card.duration === 1100), 'Kartu atau timestamp berbeda antarklien');
    const card = cards[0]!;
    taps.push(card.startAt - tapAt);
    const opening = await Promise.all(players.map(async player => {
      // Schedule the same deadline with separately measured and skewed client clocks.
      await sleep(Math.max(0, card.startAt + card.duration - (player.now() + player.offset) + 8));
      return performance.now();
    }));
    skews.push(Math.max(...opening) - Math.min(...opening));
    await speaker.ack('story');
    const listeners = players.filter(player => player !== speaker);
    await Promise.all(listeners.map(player => player.wait(() => player.state.turnId === turn && player.state.phase === 'vote')));
    assert.equal(speaker.state.required, 8);
    const votes = await Promise.all(listeners.map(listener => listener.command('vote')));
    assert.equal(votes.filter(vote => vote.type === 'ack').length, 14);
    await speaker.wait(() => speaker.state.votes.length === 14 && speaker.state.phase === 'ready');
    if (i % 25 === 0) {
      const duplicate = await listeners[0].command('vote');
      assert.equal(duplicate.type, 'error');
    }
    await speaker.ack('next');
    await Promise.all(players.map(player => player.wait(() => player.state.turnId === turn + 1 && player.state.phase === 'draw')));
    completed++;
    if (completed % 100 === 0) console.log(JSON.stringify({turns: completed, elapsedSeconds: Math.round((performance.now() - started) / 1000)}));
  }

  while (performance.now() - started < minimumMs) {
    await sleep(Math.min(5_000, minimumMs - (performance.now() - started)));
    rtts.push(...await Promise.all(players.map(player => player.ping())));
    assert(players.every(player => player.state.turnId === host.state.turnId && player.state.phase === 'draw'));
    if (Math.floor((Date.now() - began) / 1000) % 300 < 5) console.log(JSON.stringify({turns: completed, elapsedSeconds: Math.round((Date.now() - began) / 1000)}));
  }

  console.log(JSON.stringify({
    clients: players.length, turns: completed, connectedSeconds: (performance.now() - started) / 1000, wallSeconds: (Date.now() - began) / 1000,
    rttP95Ms: percentile(rtts), rttSamples: rtts.length, tapToScheduledStartP95Ms: percentile(taps),
    clockScheduledOpenSpreadP95Ms: percentile(skews), clockScheduledOpenSpreadMaxMs: percentile(skews, 1),
    rejectedSeat16: true, duplicateTurns: 0, cardDivergence: 0,
    receivedJsonBytes: players.reduce((sum, player) => sum + player.receivedBytes, 0),
    sentJsonBytes: players.reduce((sum, player) => sum + player.sentBytes, 0),
  }));
} finally {
  players.forEach(player => player.disconnect());
  await fixtureStarted.close();
}
