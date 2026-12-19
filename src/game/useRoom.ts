import { useCallback, useEffect, useRef, useState } from 'react';
import type { Action, ClientMessage, Command, EndReason, Reaction, RoomState, ServerMessage } from '../../shared/protocol';

type Connection = 'connecting' | 'online' | 'reconnecting' | 'offline' | 'failed' | 'replaced' | 'room-full' | 'signed-out' | 'name-taken';

interface RoomCallbacks {
  reaction: (emoji: Reaction, playerId: string) => void;
}

function messageId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function useRoom(sessionId: string, callbacks: RoomCallbacks) {
  const [state, setState] = useState<RoomState | null>(null);
  const [me, setMe] = useState<string | null>(null);
  const [invite, setInvite] = useState<string | null>(null);
  const [connection, setConnection] = useState<Connection>('connecting');
  const [failure, setFailure] = useState('');
  const [pending, setPending] = useState<Action[]>([]);
  const [ended, setEnded] = useState<{ reason: EndReason; host: boolean } | null>(null);
  const clockOffset = useRef(Date.now() - performance.now());
  const [clockRevision, setClockRevision] = useState(0);
  const serverNow = useCallback(() => performance.now() + clockOffset.current, []);
  const handlers = useRef(callbacks);
  handlers.current = callbacks;

  const connectionApi = useRef<{
    send: (action: Action, options?: Pick<Command, 'target' | 'emoji'>) => boolean;
    retry: () => void;
  } | null>(null);
  const send = useCallback((action: Action, options?: Pick<Command, 'target' | 'emoji'>) => (
    connectionApi.current?.send(action, options) ?? false
  ), []);
  const retry = useCallback(() => connectionApi.current?.retry(), []);

  useEffect(() => {
    let active = true;
    let stopped = false;
    let authorized = false;
    let ready = false;
    let room: RoomState | null = null;
    let playerId: string | null = null;
    let socket: WebSocket | undefined;
    let attempts = 0;
    let reconnectTimer: number | undefined;
    let probeTimer: number | undefined;
    let heartbeatTimer: number | undefined;
    let openTimer: number | undefined;
    let syncTimer: number | undefined;
    let clockTimers: number[] = [];
    let lastPacket = performance.now();
    let lastPing = 0;
    let samples: { rtt: number; offset: number }[] = [];
    let hasClockSample = false;
    let publishedOffset = clockOffset.current;
    const pings = new Map<string, number>();
    const inflight = new Map<string, Command>();

    function updatePending() {
      setPending([...inflight.values()].map(command => command.action));
    }

    function emit(message: ClientMessage) {
      if (socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount > 64 * 1024) return false;
      socket.send(JSON.stringify(message));
      return true;
    }

    function ping() {
      const id = messageId();
      const sentAt = performance.now();
      if (!emit({ type: 'ping', id, sentAt })) return;
      lastPing = sentAt;
      pings.set(id, sentAt);
      if (pings.size > 4) {
        const first = pings.keys().next().value;
        if (first) pings.delete(first);
      }
    }

    function sync() {
      if (syncTimer !== undefined) return;
      ready = false;
      setConnection('reconnecting');
      emit({ type: 'sync' });
      syncTimer = window.setTimeout(connect, 2500);
    }

    function disconnect() {
      window.clearTimeout(reconnectTimer);
      window.clearTimeout(probeTimer);
      window.clearTimeout(heartbeatTimer);
      window.clearTimeout(openTimer);
      window.clearTimeout(syncTimer);
      for (const timer of clockTimers) window.clearTimeout(timer);
      clockTimers = [];
      syncTimer = undefined;
      probeTimer = undefined;
      pings.clear();
      ready = false;
      if (socket) {
        const previous = socket;
        socket = undefined;
        previous.onopen = null;
        previous.onclose = null;
        previous.onmessage = null;
        previous.close(1000);
      }
    }

    function connect() {
      if (!active || stopped) return;
      disconnect();
      if (!navigator.onLine) {
        setConnection('offline');
        return;
      }
      setConnection(authorized || attempts ? 'reconnecting' : 'connecting');
      lastPacket = performance.now();
      const address = new URL('/ws', location.href);
      address.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      address.searchParams.set('sessionId', sessionId);
      const channel = new WebSocket(address);
      socket = channel;
      openTimer = window.setTimeout(connect, 5000);

      channel.onmessage = event => {
        if (!active || socket !== channel || typeof event.data !== 'string') return;
        let packet: ServerMessage;
        try {
          packet = JSON.parse(event.data) as ServerMessage;
        } catch {
          return;
        }
        lastPacket = performance.now();
        switch (packet.type) {
          case 'pong': {
            const sentAt = pings.get(packet.id);
            if (sentAt === undefined) break;
            pings.delete(packet.id);
            window.clearTimeout(probeTimer);
            probeTimer = undefined;
            const rtt = lastPacket - sentAt;
            if (!document.hidden) {
              samples = [...samples.slice(-7), { rtt, offset: packet.serverAt - sentAt - rtt / 2 }];
              const offset = samples.reduce((best, sample) => sample.rtt < best.rtt ? sample : best).offset;
              clockOffset.current = offset;
              if (!hasClockSample || Math.abs(offset - publishedOffset) >= 24) {
                hasClockSample = true;
                publishedOffset = offset;
                setClockRevision(revision => revision + 1);
              }
            }
            break;
          }
          case 'state': {
            const firstSnapshot = !ready && syncTimer === undefined;
            window.clearTimeout(openTimer);
            window.clearTimeout(syncTimer);
            syncTimer = undefined;
            const receivedAt = performance.now();
            if (!hasClockSample) {
              clockOffset.current = packet.serverAt - receivedAt;
              publishedOffset = clockOffset.current;
            }
            room = packet.state;
            playerId = packet.me;
            authorized = ready = true;
            attempts = 0;
            setState(room);
            setMe(playerId);
            setInvite(packet.invite ?? null);
            setConnection('online');
            if (firstSnapshot) {
              ping();
              clockTimers = [120, 320].map(delay => window.setTimeout(ping, delay));
            }
            for (const command of inflight.values()) emit(command);
            break;
          }
          case 'patch': {
            if (room && packet.seq <= room.seq) break;
            if (!ready || !room || packet.seq !== room.seq + 1) {
              sync();
              break;
            }
            room = { ...room, ...packet.changes, seq: packet.seq };
            setState(room);
            break;
          }
          case 'ack': {
            if (inflight.delete(packet.id)) updatePending();
            if (!room || packet.seq > room.seq) sync();
            break;
          }
          case 'error': {
            if (packet.id && inflight.delete(packet.id)) updatePending();
            if (!packet.id && ['unauthorized', 'session_not_found', 'room_full', 'name_taken'].includes(packet.code)) {
              stopped = true;
              setConnection(packet.code === 'room_full' ? 'room-full' : packet.code === 'name_taken' ? 'name-taken' : 'failed');
              disconnect();
            } else if (packet.seq !== undefined && (!room || packet.seq > room.seq)) {
              sync();
            }
            setFailure(packet.message);
            break;
          }
          case 'reaction':
            handlers.current.reaction(packet.emoji, packet.playerId);
            break;
          case 'invite':
            setInvite(packet.code);
            break;
          case 'ended': {
            const host = !!room?.players.find(player => player.id === playerId)?.host;
            stopped = true;
            setEnded({ reason: packet.reason, host });
            disconnect();
            break;
          }
        }
        if (ready) {
          window.clearTimeout(heartbeatTimer);
          if (probeTimer === undefined) heartbeatTimer = window.setTimeout(() => probe(false), 1450);
        }
      };

      channel.onclose = event => {
        if (socket !== channel || !active || stopped) return;
        disconnect();
        if (event.code === 4001) {
          stopped = true;
          setConnection('replaced');
          setFailure('Ruang ini sedang dibuka di tab lain.');
          return;
        }
        if (event.code === 4003) {
          stopped = true;
          setConnection('signed-out');
          setFailure('Masuk lagi untuk melanjutkan.');
          return;
        }
        setConnection(navigator.onLine ? 'reconnecting' : 'offline');
        attempts += 1;
        const delay = Math.min(authorized ? 1600 : 4000, 300 * 2 ** Math.min(attempts - 1, 4)) + Math.random() * 180;
        reconnectTimer = window.setTimeout(connect, delay);
      };
    }

    function probe(resetSamples: boolean) {
      if (stopped || document.hidden) return;
      window.clearTimeout(heartbeatTimer);
      if (socket?.readyState !== WebSocket.OPEN) {
        connect();
        return;
      }
      if (resetSamples) samples = [];
      ping();
      window.clearTimeout(probeTimer);
      probeTimer = window.setTimeout(() => {
        probeTimer = undefined;
        if (!document.hidden) connect();
      }, 1200);
    }
    const probeAfterWake = () => probe(true);

    function offline() {
      if (stopped) return;
      disconnect();
      setConnection('offline');
    }

    connectionApi.current = {
      send: (action, options) => {
        if (!ready || !room || (action !== 'react' && [...inflight.values()].some(command => command.action === action))) return false;
        const command: Command = {
          type: 'command',
          id: messageId(),
          seq: room.seq,
          turnId: room.turnId,
          action,
          ...options,
        };
        if (!emit(command)) {
          connect();
          return false;
        }
        setFailure('');
        if (action !== 'react') {
          inflight.set(command.id, command);
          updatePending();
        }
        return true;
      },
      retry: () => {
        setFailure('');
        stopped = false;
        connect();
      },
    };

    setState(null);
    setMe(null);
    setInvite(null);
    setFailure('');
    setPending([]);
    setEnded(null);
    setClockRevision(0);
    connect();
    const clockSync = window.setInterval(() => {
      if (stopped || !ready || document.hidden || socket?.readyState !== WebSocket.OPEN) return;
      if (performance.now() - lastPing >= 6500) ping();
    }, 7000);
    window.addEventListener('online', probeAfterWake);
    window.addEventListener('offline', offline);
    document.addEventListener('visibilitychange', probeAfterWake);

    return () => {
      active = false;
      connectionApi.current = null;
      window.clearInterval(clockSync);
      window.removeEventListener('online', probeAfterWake);
      window.removeEventListener('offline', offline);
      document.removeEventListener('visibilitychange', probeAfterWake);
      disconnect();
    };
  }, [sessionId]);

  return { state, me, invite, connection, failure, pending, ended, send, retry, serverNow, clockRevision };
}
