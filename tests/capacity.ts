import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {setTimeout as sleep} from 'node:timers/promises';
import {createRoom, fixture, Http, joinRoom, percentile, PlayerSocket} from './harness.js';

const rooms = 4;
const turnsPerRoom = 5;
const env = await fixture();
const sockets: PlayerSocket[] = [];
const rtts: number[] = [];
const cardIds = new Map<string, string>();

try {
  const {client: owner} = await env.signIn('capacity@cericuit.example');
  const games = await Promise.all(Array.from({length: rooms}, (_, index) =>
    createRoom(owner, 'Uji Kapasitas ' + (index + 1)),
  ));
  const groups = await Promise.all(games.map(async (game) => {
    const host = new PlayerSocket(owner, game.id);
    sockets.push(host);
    await host.connect();
    const guests = await Promise.all(Array.from({length: 14}, (_, index) =>
      joinRoom(env.origin, game.code, 'Pemain ' + (index + 1)),
    ));
    const listeners = guests.map(client => new PlayerSocket(client, game.id));
    sockets.push(...listeners);
    await Promise.all(listeners.map(listener => listener.connect()));
    await host.wait(() => host.state.players.filter(player => player.connected).length === 15);
    const excess = await new Http(env.origin).request('/api/invites/' + game.code + '/join', 'POST', {
      name: 'Pemain ke-16', avatar: '🐥',
    });
    assert.equal(excess.status, 409, await excess.text());
    return {host, listeners};
  }));
  const started = performance.now();
  await Promise.all(groups.map(async ({host, listeners}) => {
    const group = [host, ...listeners];
    await host.ack('start');
    await Promise.all(group.map(client => client.wait(() => client.state.status === 'playing')));
    const seatOrder = host.state.players.map(player => player.id);
    const bySeat = new Map(group.map(client => [client.me, client]));
    for (let turn = 0; turn < turnsPerRoom; turn++) {
      rtts.push(...await Promise.all(group.map(client => client.ping())));
      const speaker = bySeat.get(seatOrder[turn])!;
      assert.equal(speaker.state.activeId, speaker.me);
      await speaker.ack('draw');
      const cards = await Promise.all(group.map(client => client.wait(() => client.state.card)));
      const card = cards[0];
      assert(cards.every(shown => shown.id === card.id && shown.startAt === card.startAt));
      const room = speaker.state.sessionId;
      assert.equal(cardIds.get(card.id) ?? room, room);
      cardIds.set(card.id, room);
      await sleep(Math.max(0, card.startAt + card.duration - Date.now() + 8));
      await speaker.ack('story');
      const audience = group.filter(listener => listener !== speaker);
      await Promise.all(audience.map(listener => listener.wait(() => listener.state.phase === 'vote')));
      await Promise.all(audience.map(listener => listener.ack('vote')));
      await speaker.wait(() => speaker.state.phase === 'ready' && speaker.state.votes.length === 14);
      await speaker.ack('next');
      await Promise.all(group.map(listener => listener.wait(() => listener.state.phase === 'draw')));
    }
  }));
  console.log(JSON.stringify({
    rooms, clients: sockets.length, totalTurns: rooms * turnsPerRoom,
    rttP95Ms: percentile(rtts), rttSamples: rtts.length, elapsedMs: Math.round(performance.now() - started),
    cardDivergence: 0, rejectedExcessPerRoom: rooms,
  }));
} finally {
  sockets.forEach(socket => socket.disconnect());
  await env.close();
}
