import assert from 'node:assert/strict';
import {spawn, type ChildProcess} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {createServer} from 'node:net';
import {setTimeout as sleep} from 'node:timers/promises';
import {Pool} from 'pg';
import {SMTPServer} from 'smtp-server';
import {WebSocket} from 'ws';
import type {Action, Command, RoomState, ServerMessage} from '../shared/protocol.js';

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const address = server.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return address.port;
}

export class Http {
  private readonly cookies = new Map<string, string>();

  constructor(readonly origin: string) {}

  get cookie() { return [...this.cookies.values()].join('; '); }

  async request<T>(path: string, method = 'GET', body?: unknown) {
    const response = await fetch(new URL(path, this.origin), {
      method, redirect: 'manual',
      headers: {Origin: this.origin, Cookie: this.cookie, ...(body === undefined ? {} : {'Content-Type': 'application/json'})},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [value] = cookie.split(';');
      this.cookies.set(value.split('=')[0], value);
    }
    return response as Response & {json(): Promise<T>};
  }

  async ok<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await this.request<T>(path, method, body);
    const data: T = await response.json();
    assert(response.ok, JSON.stringify({method, path, status: response.status, data}));
    return data;
  }
}

export type Fixture = Awaited<ReturnType<typeof fixture>>;
export async function fixture() {
  const adminUrl = new URL(process.env.QA_DATABASE_URL ?? 'postgresql://localhost/postgres');
  const dbName = 'cericuit_qa_' + randomBytes(9).toString('hex');
  const admin = new Pool({connectionString: adminUrl.href});
  await admin.query(`CREATE DATABASE "${dbName}"`);
  adminUrl.pathname = '/' + dbName;
  const messages: string[] = [];
  const smtp = new SMTPServer({
    disabledCommands: ['AUTH', 'STARTTLS'],
    onData(stream, _session, callback) {
      let message = '';
      stream.on('data', (chunk: Buffer) => { message += chunk.toString(); });
      stream.on('end', () => {messages.push(message.replace(/=\r?\n/g, '').replace(/=3D/g, '=')); callback();});
    },
  });
  const smtpPort = await freePort();
  const port = await freePort();
  await new Promise<void>(resolve => smtp.listen(smtpPort, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${port}`;
  let processHandle: ChildProcess | undefined;
  let output = '';
  async function start() {
    const child = spawn(process.execPath, ['build/server/index.js'], {
      env: {
        ...process.env,
        NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(port), APP_ORIGIN: origin,
        DATABASE_URL: adminUrl.href, SESSION_SECRET: 'test-' + dbName.padEnd(36, '0'),
        SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtpPort), SMTP_SECURE: 'false', SMTP_REQUIRE_TLS: 'false',
        SMTP_USER: '', SMTP_PASSWORD: '', MAIL_FROM: 'cericuit@qa.example',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    processHandle = child;
    child.stdout?.on('data', chunk => {output = (output + chunk).slice(-12_000);});
    child.stderr?.on('data', chunk => {output = (output + chunk).slice(-12_000);});
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        if ((await fetch(origin + '/api/me')).ok) return;
      } catch {}
      if (child.exitCode !== null) break;
      await sleep(100);
    }
    throw new Error('Server QA gagal mulai. ' + output);
  }
  async function stop(signal: NodeJS.Signals = 'SIGTERM') {
    const child = processHandle;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>(resolve => {child.once('exit', () => resolve()); child.kill(signal);});
  }
  async function close() {
    await stop();
    await new Promise<void>(resolve => smtp.close(() => resolve()));
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await admin.end();
  }
  async function latestLink(email: string) {
    const sent = [...messages].reverse().find(mail => mail.includes(email));
    assert(sent, 'Email SMTP belum diterima untuk ' + email);
    const link = sent.match(/https?:\/\/[^\s<>]+\/api\/auth\/verify\?token=[A-Za-z0-9_-]+/)?.[0];
    assert(link, 'Tautan masuk tidak ditemukan pada email SMTP.');
    return link;
  }
  async function signIn(email: string, next = '/ruangku') {
    const client = new Http(origin);
    await client.ok('/api/auth/link', 'POST', {email, next});
    const link = await latestLink(email);
    assert.equal((await client.request(link)).status, 200);
    const response = await client.request('/api/auth/verify', 'POST', {token: new URL(link).searchParams.get('token')});
    assert.equal(response.headers.get('location'), next);
    assert.ok(client.cookie);
    return {client, link};
  }
  try {await start();}
  catch (error) {await close(); throw error;}
  return {origin, start, stop, close, signIn, latestLink};
}

export class PlayerSocket {
  private socket?: WebSocket;
  private readonly listeners = new Set<() => void>();
  state!: RoomState;
  me = '';
  invite?: string;
  end?: string;
  receivedBytes = 0;
  sentBytes = 0;
  readonly replies = new Map<string, Extract<ServerMessage, {type: 'ack' | 'error' | 'pong'}>>();
  offset = 0;
  bestRtt = Infinity;

  constructor(readonly http: Http, readonly session: string, readonly wsOrigin = http.origin, readonly clockSkew = 0) {}
  now() {return Date.now() + this.clockSkew;}
  async connect() {
    this.me = '';
    this.end = undefined;
    const url = new URL('/ws', this.wsOrigin.replace('http', 'ws'));
    url.searchParams.set('sessionId', this.session);
    const socket = new WebSocket(url, {headers: {Origin: this.http.origin, Cookie: this.http.cookie}});
    this.socket = socket;
    socket.on('error', () => {});
    socket.on('message', raw => {
      if (this.socket !== socket) return;
      const serialized = raw.toString();
      this.receivedBytes += Buffer.byteLength(serialized);
      const msg = JSON.parse(serialized) as ServerMessage;
      if (msg.type === 'state') {
        this.me = msg.me;
        this.state = msg.state;
        this.invite = msg.invite;
      } else if (msg.type === 'patch') {
        if (this.state && msg.seq === this.state.seq + 1) this.state = {...this.state, ...msg.changes, seq: msg.seq};
        else if (!this.state || msg.seq > this.state.seq) this.send({type: 'sync'});
      } else if (msg.type === 'invite') this.invite = msg.code;
      else if (msg.type === 'ended') this.end = msg.reason;
      else if ((msg.type === 'ack' || msg.type === 'error' || msg.type === 'pong') && msg.id) this.replies.set(msg.id, msg);
      for (const listener of this.listeners) listener();
    });
    await this.wait(() => this.me);
  }

  disconnect() {this.socket?.terminate();}

  wait<T>(get: () => T, timeout = 9_000): Promise<NonNullable<T>> {
    const source = new Error().stack?.split('\n').slice(2, 5).join('\n');
    return new Promise((resolve, reject) => {
      const check = () => {
        const result = get();
        if (result) {cleanup(); resolve(result as NonNullable<T>);}
      };
      const timer = setTimeout(() => {
        cleanup(); reject(new Error(`WS wait timed out (seq=${this.state?.seq}, phase=${this.state?.phase}, pause=${this.state?.paused})\n${source}`));
      }, timeout);
      const cleanup = () => {clearTimeout(timer); this.listeners.delete(check);};
      this.listeners.add(check);
      check();
    });
  }

  send(value: unknown) {
    const raw = JSON.stringify(value);
    this.sentBytes += Buffer.byteLength(raw);
    this.socket!.send(raw);
  }

  async command(action: Action, extra: Partial<Command> = {}) {
    const id = extra.id ?? randomBytes(12).toString('hex');
    this.replies.delete(id);
    this.send({type: 'command', id, action, turnId: this.state.turnId, seq: this.state.seq, ...extra});
    const response = await this.wait(() => this.replies.get(id));
    this.replies.delete(id);
    return response;
  }

  async ack(action: Action, extra?: Partial<Command>) {
    const response = await this.command(action, extra);
    assert.equal(response.type, 'ack', JSON.stringify(response));
    return response;
  }

  async ping() {
    const id = randomBytes(10).toString('hex');
    const sentAt = this.now();
    this.send({type: 'ping', id, sentAt});
    const reply = await this.wait(() => this.replies.get(id));
    this.replies.delete(id);
    assert.equal(reply.type, 'pong');
    const arrived = this.now();
    const rtt = arrived - sentAt;
    if (rtt <= this.bestRtt) {
      this.bestRtt = rtt;
      this.offset = reply.serverAt - (sentAt + arrived) / 2;
    }
    return rtt;
  }
}

export async function createRoom(client: Http, name: string, access = 'private') {
  const draft = await client.ok<{room:{id:string}; revision:number}>('/api/rooms', 'POST');
  const session = await client.ok<{id:string;code:string}>(`/api/rooms/${draft.room.id}/open`, 'POST', {
    name, access, collectionId: null, collectionName: name + ' koleksi',
    revision: draft.revision,
    cards: Array.from({length: 19}, (_, i) => ({text: `Apa cerita favoritmu nomor ${i + 1}?`, category: 'Cerita'})),
  });
  return {...session, room: draft.room.id};
}

export async function joinRoom(origin: string, code: string, name: string) {
  const client = new Http(origin);
  await client.ok('/api/invites/' + code + '/join', 'POST', {name, avatar: '🐥'});
  return client;
}

export function percentile(samples: number[], p = .95) {
  const sorted = [...samples].sort((a, b) => a - b);
  return Math.round((sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? 0) * 100) / 100;
}
