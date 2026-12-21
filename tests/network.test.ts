import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import test from 'node:test';
import {performance} from 'node:perf_hooks';
import {randomInt} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {WebSocket, WebSocketServer, type RawData} from 'ws';
import {createRoom, fixture, joinRoom, percentile, PlayerSocket} from './harness.js';

// Model added transport delay and retransmission time without changing host networking.
async function shapedSocket(origin: string) {
  const server = createServer();
  const gateway = new WebSocketServer({server, perMessageDeflate: false, autoPong: false});
  const sockets = new Set<WebSocket>();
  let totalFrames = 0, delayedFrames = 0;
  gateway.on('connection', (client, request) => {
    const upstream = new WebSocket(origin.replace('http', 'ws') + request.url, {
      headers: {Origin: origin, Cookie: request.headers.cookie ?? ''},
      autoPong: false,
    });
    sockets.add(client); sockets.add(upstream);
    const finish = () => {client.terminate(); upstream.terminate(); sockets.delete(client); sockets.delete(upstream);};
    client.on('close', finish); upstream.on('close', finish);
    client.on('error', finish); upstream.on('error', finish);
    function forward(from: WebSocket, to: WebSocket) {
      const queue: Array<{at: number; transmit: () => void}> = [];
      let timer: ReturnType<typeof setTimeout> | undefined;
      function flush() {
        timer = undefined;
        while (queue.length && queue[0].at <= performance.now()) {
          const frame = queue.shift()!;
          if (to.readyState === WebSocket.OPEN) frame.transmit();
        }
        if (queue.length) timer = setTimeout(flush, Math.max(1, Math.ceil(queue[0].at - performance.now())));
      }
      function enqueue(transmit: () => void) {
        totalFrames++;
        const loss = totalFrames % 33 === 0;
        if (loss) delayedFrames++;
        const at = Math.max(queue.at(-1)?.at ?? 0, performance.now() + 150 + randomInt(-6, 7) + (loss ? 160 : 0));
        queue.push({at, transmit});
        if (!timer) flush();
      }
      from.on('message', (data: RawData) => enqueue(() => to.send(data, {binary: false})));
      from.on('ping', data => enqueue(() => to.ping(data)));
      from.on('pong', data => enqueue(() => to.pong(data)));
    }
    upstream.once('open', () => {forward(client, upstream); forward(upstream, client);});
  });
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return {
    origin: 'http://127.0.0.1:' + address.port,
    metrics: () => ({totalFrames, delayedFrames}),
    async close() {
      sockets.forEach(socket => socket.terminate());
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}

const docker = promisify(execFile);
async function packetShapedSocket(origin: string) {
  const app = new URL(origin);
  const {stdout} = await docker('docker', [
    'run', '--rm', '-d', '--cap-add', 'NET_ADMIN', '--add-host', 'host.docker.internal:host-gateway',
    '-p', '127.0.0.1::8787',
    '-e', 'UPSTREAM=host.docker.internal:' + app.port,
    '-e', 'ONE_WAY_DELAY_MS=' + (process.env.QA_NETEM_DELAY ?? '150'),
    '-e', 'PACKET_LOSS_PERCENT=' + (process.env.QA_NETEM_LOSS ?? '3'),
    'cericuit-netem:qa',
  ]);
  const container = stdout.trim();
  const close = () => docker('docker', ['stop', '-t', '1', container]).then(() => undefined);
  try {
    const {stdout: mapping} = await docker('docker', ['port', container, '8787/tcp']);
    const port = mapping.trim().split(':').at(-1);
    const proxyOrigin = 'http://127.0.0.1:' + port;
    for (let retry = 0; retry < 10; retry++) {
      try {
        if ((await fetch(proxyOrigin + '/healthz', {signal: AbortSignal.timeout(3_000)})).ok) {
          return {
            origin: proxyOrigin,
            close,
            async metrics() {
              const {stdout: statistics} = await docker('docker', ['exec', container, 'tc', '-s', 'qdisc', 'show', 'dev', 'eth0']);
              const netem = /Sent (\d+) bytes (\d+) pkt \(dropped (\d+)/.exec(statistics);
              return {packets: Number(netem?.[2]), dropped: Number(netem?.[3])};
            },
          };
        }
      } catch {}
      await sleep(100);
    }
    throw new Error('Docker netem tidak dapat menjangkau server QA.');
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}

test('shaped network and independent rooms', {timeout: 75_000}, async () => {
  const env = await fixture();
  const packetShape = process.env.QA_NETEM === '1';
  const proxy = await (packetShape ? packetShapedSocket(env.origin) : shapedSocket(env.origin)).catch(async error => {await env.close(); throw error;});
  const players: PlayerSocket[] = [];
  try {
    const owner = (await env.signIn('network@cericuit.example')).client;
    const main = await createRoom(owner, 'Jaringan lambat');
    const secondary = await createRoom(owner, 'Ruang terpisah');
    const host = new PlayerSocket(owner, main.id, proxy.origin);
    const isolated = new PlayerSocket(owner, secondary.id);
    players.push(host, isolated);
    await Promise.all([host.connect(), isolated.connect()]);
    const guests = await Promise.all(Array.from({length: 14}, (_, i) => joinRoom(env.origin, main.code, 'Jaringan ' + i)));
    const listeners = guests.map((guest, i) => new PlayerSocket(guest, main.id, proxy.origin, (i - 6) * 70));
    players.push(...listeners);
    await Promise.all(listeners.map(player => player.connect()));
    await host.wait(() => host.state.players.filter(player => player.connected).length === 15);
    const rtts: number[] = [];
    const group = [host, ...listeners];
    for (let i = 0; i < 7; i++) rtts.push(...await Promise.all(group.map(player => player.ping())));
    await host.ack('start');
    await host.ack('draw');
    const cards = await Promise.all(group.map(player => player.wait(() => player.state.card)));
    assert(cards.every(card => card?.id === cards[0]?.id && card?.startAt === cards[0]?.startAt));
    const card = cards[0]!;
    const timestamps = await Promise.all(group.map(async player => {
      await sleep(Math.max(0, card.startAt + card.duration - (player.now() + player.offset) + 8));
      return performance.now();
    }));
    await host.ack('story');
    await Promise.all(listeners.map(player => player.wait(() => player.state.phase === 'vote')));
    await Promise.all(listeners.map(player => player.ack('vote')));
    await host.wait(() => host.state.phase === 'ready' && host.state.votes.length === 14);
    assert.equal(isolated.state.status, 'lobby');
    assert.equal(isolated.state.card, null);
    assert.equal(isolated.state.players.length, 1);
    const reconnect = performance.now();
    listeners[0].disconnect();
    await host.wait(() => host.state.players.some(player => player.id === listeners[0].me && !player.connected));
    await listeners[0].connect();
    assert.equal(listeners[0].state.card?.id, card.id);
    const reconnectMs = Math.round(performance.now() - reconnect);
    const previousSeat = listeners[1].me;
    listeners[1].disconnect();
    const moved = new PlayerSocket(listeners[1].http, main.id);
    players.push(moved);
    await moved.connect();
    assert.equal(moved.me, previousSeat);
    assert.equal(moved.state.card?.id, card.id);
    // The seat still looks connected in the host's old state, so wait for the route switch itself.
    await host.wait(() => host.state.seq >= moved.state.seq && host.state.players.some(player => player.id === moved.me && player.connected));
    await host.ack('next');
    console.log(JSON.stringify({
      profile: packetShape ? 'Linux netem TCP' : '300 ms nominal plus jitter and modeled 3% retransmission stalls',
      players: group.length, rttP95Ms: percentile(rtts),
      scheduledOpenSpreadMs: Math.round(Math.max(...timestamps) - Math.min(...timestamps)),
      reconnectWithDisconnectDetectionMs: reconnectMs, sameSeatAfterRouteSwitch: true, ...await proxy.metrics(),
    }));
  } finally {
    players.forEach(player => player.disconnect());
    try {await proxy.close();}
    finally {await env.close();}
  }
});
