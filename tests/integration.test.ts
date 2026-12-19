import assert from 'node:assert/strict';
import test from 'node:test';
import {performance} from 'node:perf_hooks';
import {setTimeout as sleep} from 'node:timers/promises';
import {createRoom, fixture, Http, joinRoom, PlayerSocket} from './harness.js';

test('HTTP permissions, private room isolation, one-time login and persistent collection versions', {timeout: 40_000}, async () => {
  const env = await fixture();
  try {
    const {client: owner, link} = await env.signIn('ownership@cericuit.example', '/buat');
    const anon = new Http(env.origin);
    const second = await anon.request(link);
    assert.match(second.headers.get('location')!, /\/masuk\?/);
    assert.equal((await anon.request('/api/rooms')).status, 401);
    const hidden = await createRoom(owner, 'Rahasia Pagi');
    const visible = await createRoom(owner, 'Obrolan Siang', 'public');
    const {rooms} = await anon.ok<{rooms: Array<{id:string}>}>('/api/explore');
    assert.deepEqual(rooms.map(room => room.id), [visible.id]);
    const {client: stranger} = await env.signIn('stranger@cericuit.example');
    assert.equal((await stranger.request('/api/rooms/' + hidden.room)).status, 404);
    assert.equal((await stranger.request('/api/sessions/' + hidden.id + '/invite')).status, 404);
    const guest = await joinRoom(env.origin, visible.code, 'Bimo');
    const report = await guest.request('/api/sessions/' + visible.id + '/report', 'POST', {reason:'Ruang ini perlu ditinjau.'});
    assert.ok(report.ok, await report.text());
    assert.ok(!(await guest.request('/api/sessions/' + hidden.id + '/report', 'POST', {reason:'Tidak boleh dilaporkan.'})).ok);
    const saved = await owner.ok<{draft: Record<string, unknown>;revision: number; room:{collectionId:string}}>('/api/rooms/' + hidden.room);
    const malformed = await owner.request('/api/rooms/' + hidden.room, 'PUT', {...saved.draft, revision: saved.revision, cards: [{text: '   '}]});
    assert.equal(malformed.status, 400);
    const unchanged = await owner.ok<{revision:number}>('/api/rooms/' + hidden.room);
    assert.equal(unchanged.revision, saved.revision);
    await owner.ok('/api/me', 'DELETE');
    assert.equal((await owner.ok<{user: unknown}>('/api/me')).user, null);
    assert.equal((await anon.request('/api/invites/' + hidden.code)).status, 404);
    const invalidCodeClient = new Http(env.origin);
    for (let i = 0; i < 101; i++) {
      const attempt = await invalidCodeClient.request('/api/invites/INVALID9');
      if (attempt.status === 429) break;
      assert.equal(attempt.status, 404);
      assert.ok(i < 100, 'Perlu pembatasan percobaan kode');
    }
  } finally {await env.close();}
});

test('real-time reconnection, crash recovery, quorum and room lifecycle', {timeout: 85_000}, async () => {
  const env = await fixture();
  const sockets: PlayerSocket[] = [];
  try {
    const {client: owner} = await env.signIn('game@cericuit.example');
    const session = await createRoom(owner, 'Kembali Bercerita');
    const host = new PlayerSocket(owner, session.id);
    sockets.push(host); await host.connect();
    const guest = await joinRoom(env.origin, session.code, 'Naya');
    const duplicate = await new Http(env.origin).request('/api/invites/' + session.code + '/join', 'POST', {name: 'naya', avatar: '🐥'});
    assert.equal(duplicate.status, 409);
    const naya = new PlayerSocket(guest, session.id);
    const ayu = new PlayerSocket(await joinRoom(env.origin, session.code, 'Ayu'), session.id);
    sockets.push(naya, ayu);
    await naya.connect(); await ayu.connect();
    await host.wait(() => host.state.players.filter(player => player.connected).length === 3);
    await host.ack('start');
    await naya.wait(() => naya.state.activeId === host.me);
    assert.equal((await naya.command('draw')).type, 'error');
    await host.ack('draw');
    const card = await ayu.wait(() => ayu.state.card);
    assert.equal((await host.command('story')).type, 'error');
    const oldHost = host.me;
    host.disconnect();
    await naya.wait(() => naya.state.paused === 'host');
    const reconnectStarted = performance.now();
    await host.connect();
    await host.wait(() => host.state.paused === null);
    const reconnectMs = performance.now() - reconnectStarted;
    assert.equal(host.me, oldHost);
    assert.equal(host.state.card?.id, card.id);
    await env.stop('SIGKILL');
    await env.start();
    const recoveryStarted = performance.now();
    await host.connect(); await naya.connect(); await ayu.connect();
    await host.wait(() => host.state.paused === null);
    const restartReconnectMs = performance.now() - recoveryStarted;
    assert.equal(host.state.card?.id, card.id);
    assert.equal(host.state.card?.startAt, card.startAt);
    await sleep(Math.max(0, card.startAt + card.duration - Date.now() + 10));
    await host.ack('story');
    await naya.wait(() => naya.state.phase === 'vote');
    assert.equal(naya.state.required, 2);
    const late = new PlayerSocket(await joinRoom(env.origin, session.code, 'Dito'), session.id);
    sockets.push(late); await late.connect();
    assert.equal(late.state.card?.id, card.id);
    assert.equal((await late.command('vote')).type, 'error');
    assert.equal((await host.command('vote')).type, 'error');
    await Promise.all([naya.ack('vote'), ayu.ack('vote')]);
    await host.wait(() => host.state.phase === 'ready');
    assert.equal((await host.command('next', {turnId: host.state.turnId! + 1})).type, 'error');
    await host.ack('next');
    await naya.wait(() => naya.state.activeId === naya.me);
    await naya.ack('draw');
    const activeCard = await host.wait(() => host.state.card);
    naya.disconnect();
    await host.wait(() => host.state.paused === 'active');
    await naya.connect();
    assert.equal(naya.state.card?.id, activeCard.id);
    naya.disconnect();
    const nayaOld = naya.me;
    const nayaTurn = host.state.turnId!;
    await host.wait(() => host.state.activeId === ayu.me && host.state.turnId === nayaTurn + 1, 35_000);
    const resumed = new PlayerSocket(guest, session.id);
    sockets.push(resumed); await resumed.connect();
    assert.notEqual(resumed.me, nayaOld);
    assert.equal(resumed.state.players.at(-1)?.id, resumed.me);
    assert.equal((await ayu.command('close')).type, 'error');
    const oldCode = host.invite;
    await host.ack('rotate');
    const freshCode = await host.wait(() => host.invite !== oldCode && host.invite);
    assert.ok(!(await new Http(env.origin).request('/api/invites/' + oldCode)).ok);
    await host.ack('kick', {target: late.me});
    await late.wait(() => late.end === 'kicked');
    await host.ack('close');
    await ayu.wait(() => ayu.end === 'closed');
    assert.equal((await new Http(env.origin).request('/api/invites/' + freshCode)).status, 410);
    const reopened = await owner.ok<{id:string;code:string}>('/api/rooms/' + session.room + '/reopen', 'POST');
    assert.notEqual(reopened.id, session.id);
    assert.notEqual(reopened.code, freshCode);
    console.log(JSON.stringify({reconnectMs: Math.round(reconnectMs), restartReconnectMs: Math.round(restartReconnectMs), stableCardAfterCrash: true}));
  } finally {
    sockets.forEach(socket => socket.disconnect());
    await env.close();
  }
});

test('multiple rooms run concurrent independent turns on one server', {timeout: 40_000}, async () => {
  const env = await fixture();
  const sockets: PlayerSocket[] = [];
  try {
    const {client: owner} = await env.signIn('multiroom@cericuit.example');
    const rooms = await Promise.all(Array.from({length: 10}, (_, i) => createRoom(owner, 'Ruang ' + i)));
    const cards = await Promise.all(rooms.map(async room => {
      const host = new PlayerSocket(owner, room.id);
      const guest = new PlayerSocket(await joinRoom(env.origin, room.code, 'Teman'), room.id);
      sockets.push(host, guest);
      await Promise.all([host.connect(), guest.connect()]);
      await host.wait(() => host.state.canStart);
      await host.ack('start');
      await host.ack('draw');
      const card = await guest.wait(() => guest.state.card);
      assert.equal(host.state.card?.id, card.id);
      assert.equal(guest.state.sessionId, room.id);
      await sleep(Math.max(0, card.startAt + card.duration - Date.now() + 10));
      await host.ack('story');
      await guest.wait(() => guest.state.phase === 'vote');
      await guest.ack('vote');
      await host.wait(() => host.state.phase === 'ready');
      await host.ack('next');
      await guest.wait(() => guest.state.activeId === guest.me);
      return card.id;
    }));
    assert.equal(new Set(cards).size, rooms.length);
    console.log(JSON.stringify({independentRooms: rooms.length, simultaneousPlayers: sockets.length, cardDivergence: 0}));
  } finally {
    sockets.forEach(socket => socket.disconnect());
    await env.close();
  }
});
