import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { reactions } from '../../shared/protocol';
import type { Action, Player, Reaction, RoomState } from '../../shared/protocol';
import { api, json, message } from '../api';
import { Brand, Chick, Dialog } from '../ui';
import { useRoomAudio } from './audio';
import { Card } from './Card';
import { useRoom } from './useRoom';
import './game.css';

type Panel = 'players' | 'invite' | 'close' | 'leave' | 'report';
const reactionLabels = ['Suka', 'Tertawa', 'Terharu', 'Tepuk tangan', 'Terkejut'];

interface GameProps {
  sessionId: string;
  onClosed: (host: boolean) => void;
  onExit: () => void;
}

function useReducedMotion() {
  const [reduced, setReduced] = useState(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  useEffect(() => {
    const query = matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReduced(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return reduced;
}

function previousInvite(sessionId: string) {
  try {
    const path = sessionStorage.getItem('cericuit.join.' + sessionId);
    if (path && /^\/gabung\/[A-Z0-9]{6,32}$/i.test(path)) return path + '?rename=1';
  } catch {
    // The room still works when session storage is unavailable.
  }
  return '/jelajahi';
}

function PlayerList({ players, activeId, me, canKick, onKick }: {
  players: Player[];
  activeId: string | null;
  me: string | null;
  canKick: boolean;
  onKick: (player: Player) => void;
}) {
  return <ol className="cc-players">
    {players.map(player => <li key={player.id} aria-current={player.id === activeId ? 'true' : undefined}>
      <span className="cc-avatar" aria-hidden="true">{player.avatar}</span>
      <span className="cc-player-name">
        <strong>{player.name}{player.id === me ? ' (kamu)' : ''}</strong>
        <small>{[player.host ? 'Host' : '', player.id === activeId ? 'Sedang bercerita' : '', player.connected ? '' : 'Koneksi putus'].filter(Boolean).join(' · ')}</small>
      </span>
      {canKick && !player.host && <button className="cc-link" onClick={() => onKick(player)} aria-label={`Keluarkan ${player.name}`}>Keluarkan</button>}
    </li>)}
  </ol>;
}

function actionLabel(state: RoomState, me: string | null, active?: Player, next?: Player) {
  const ownTurn = me === state.activeId;
  const voted = !!me && state.votes.includes(me);
  const waiting = `Menunggu persetujuan · ${state.votes.length}/${state.required}`;
  switch (state.phase) {
    case 'draw':
      return ownTurn ? { action: 'draw' as const, text: '✦　Tarik kartu　✦' } : { text: `Menunggu ${active?.name ?? 'pemain'} menarik kartu` };
    case 'story':
      return ownTurn ? { action: 'story' as const, text: 'Aku sudah cerita' } : { text: `Dengarkan cerita ${active?.name ?? 'temanmu'}` };
    case 'vote':
      if (voted) return { text: '✓ Kamu sudah setuju' };
      if (!ownTurn && me && state.eligible.includes(me)) return { action: 'vote' as const, text: 'Setuju' };
      return { text: waiting };
    case 'ready':
      return ownTurn ? { action: 'next' as const, text: `Lanjut ke ${next?.name ?? 'pemain berikutnya'} →` } : { text: `Menunggu ${active?.name ?? 'pencerita'} melanjutkan` };
    default: return { text: 'Menunggu pemain…' };
  }
}

function subtitle(state: RoomState, me: string | null, active?: Player, next?: Player) {
  switch (state.phase) {
    case 'draw':
      return next ? `Berikutnya • ${next.name}` : 'Tunggu temanmu bergabung';
    case 'story':
      return me === state.activeId ? 'Ceritakan jawabanmu ke teman-teman' : `Dengarkan jawaban ${active?.name ?? 'temanmu'}`;
    case 'vote':
      return me && me !== state.activeId && !state.eligible.includes(me)
        ? 'Kamu bisa ikut memilih mulai giliran berikutnya'
        : `${state.votes.length}/${state.required} persetujuan · Butuh separuh pemain`;
    case 'ready':
      return `✓ ${state.votes.length} pemain setuju`;
    default:
      return '';
  }
}

export default function Game({ sessionId, onClosed, onExit }: GameProps) {
  const reactionLayer = useRef<HTMLDivElement>(null);
  const actionButton = useRef<HTMLButtonElement>(null);
  const restoreActionFocus = useRef(false);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [kick, setKick] = useState<Player | null>(null);
  const [settledKey, setSettledKey] = useState('');
  const [copied, setCopied] = useState('');
  const [report, setReport] = useState('');
  const [reportError, setReportError] = useState('');
  const [reportState, setReportState] = useState<'idle' | 'sending' | 'done'>('idle');
  const reduced = useReducedMotion();
  const reducedRef = useRef(reduced);
  reducedRef.current = reduced;

  function renderReaction(emoji: Reaction) {
    const layer = reactionLayer.current;
    if (!layer || document.hidden || layer.childElementCount >= 24) return;
    const mark = document.createElement('span');
    mark.className = 'cc-reaction-flight';
    mark.textContent = emoji;
    const side = Math.random() < 0.5 ? -1 : 1;
    mark.style.insetInlineStart = side === -1 ? '0' : 'auto';
    mark.style.insetInlineEnd = side === 1 ? '0' : 'auto';
    layer.append(mark);
    const animation = mark.animate(
      [
        { opacity: 1 },
        { transform: reducedRef.current ? 'none' : `translate(${side * (6 + Math.random() * 12)}px, -155px) rotate(${side * 12}deg)`, opacity: 0 },
      ],
      { duration: 950, easing: 'ease-out' },
    );
    void animation.finished.then(() => mark.remove(), () => mark.remove());
  }

  const room = useRoom(sessionId, { reaction: renderReaction });
  const audio = useRoomAudio(!room.ended && !['failed', 'replaced', 'name-taken', 'signed-out'].includes(room.connection));
  const { state, me, invite, connection, pending, ended, send, serverNow, clockRevision } = room;
  const online = connection === 'online';
  const own = state?.players.find(player => player.id === me);
  const host = !!own?.host;
  const active = state?.players.find(player => player.id === state.activeId);
  const next = state?.players.find(player => player.id === state.nextId);
  const cardKey = state?.card ? `${state.turnId}:${state.card.startAt}` : `draw:${state?.turnId}`;
  const transitioning = !!state?.card && cardKey !== settledKey;
  const busy = pending.some(action => ['draw', 'story', 'vote', 'next', 'start'].includes(action));

  useEffect(() => {
    if (ended?.reason === 'closed') onClosed(ended.host);
  }, [ended, onClosed]);
  useEffect(() => setCopied(''), [invite]);

  function perform(action: Action, target?: string) {
    const queued = send(action, target ? { target } : undefined);
    if (queued && action === 'vote') audio.audio.cue(645);
    return queued;
  }

  function closePanel() {
    setPanel(null);
    setKick(null);
    setCopied('');
  }

  const url = invite ? new URL('/gabung/' + encodeURIComponent(invite), location.href).href : '';

  async function copyInvite(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied('✓ Disalin');
    } catch {
      setCopied('Pilih dan salin kode atau tautan di bawah.');
    }
  }

  async function sendReport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (reportState !== 'idle') return;
    setReportError('');
    setReportState('sending');
    try {
      await api('/sessions/' + encodeURIComponent(sessionId) + '/report', json('POST', { reason: report.trim() }));
      setReportState('done');
    } catch (error) {
      setReportState('idle');
      setReportError(message(error));
    }
  }

  const connectionText = {
    connecting: 'Menyambungkan ke ruang…',
    online: '',
    reconnecting: 'Koneksi terputus. Kami sedang menyambungkan lagi.',
    offline: 'Kamu sedang offline. Kami akan menyambungkan lagi saat jaringan kembali.',
    failed: 'Ruang tidak dapat dibuka. Periksa kembali undangannya.',
    replaced: 'Ruang ini sedang dibuka di tab lain.',
    'room-full': 'Semua kursi terisi.',
    'name-taken': 'Namamu sudah dipakai. Masuk kembali dengan nama lain.',
    'signed-out': 'Masuk lagi untuk melanjutkan.',
  }[connection];
  const showConnectionError = ['failed', 'replaced', 'room-full', 'name-taken', 'signed-out'].includes(connection);

  const pauseText = state?.paused ? {
    host: 'Permainan dijeda. Menunggu host kembali.',
    active: `Permainan dijeda. Menunggu ${active?.name ?? 'pencerita'} kembali.`,
    players: 'Permainan dijeda. Butuh minimal dua pemain.',
  }[state.paused] : '';
  const isPlaying = state?.status === 'playing';
  const action = isPlaying ? actionLabel(state, me, active, next) : {
    action: host ? 'start' as const : undefined,
    text: host ? 'Mulai' : 'Menunggu host memulai',
  };
  const canAct = !!action.action && online && !busy && !transitioning && (isPlaying ? !state.paused : !!state?.canStart);

  useEffect(() => {
    if (canAct && action.action === 'story' && restoreActionFocus.current) {
      restoreActionFocus.current = false;
      if (document.activeElement === document.body) actionButton.current?.focus({ preventScroll: true });
    }
  }, [action.action, canAct]);

  function drawWithFocus(keyboard: boolean) {
    if (perform('draw') && keyboard) restoreActionFocus.current = true;
  }

  if (ended && ended.reason !== 'closed') {
    return <main className="cc-game cc-result">
      <Brand />
      <Chick />
      <h1>{ended.reason === 'kicked' ? 'Kamu sudah keluar dari ruang' : 'Sampai ketemu lagi!'}</h1>
      <p>{ended.reason === 'kicked' ? 'Host telah mengeluarkanmu dari sesi.' : 'Terima kasih sudah ikut bercerita.'}</p>
      <button className="cc-primary" onClick={onExit}>Kembali</button>
    </main>;
  }

  return <main className={`cc-game${isPlaying ? ' cc-game-playing' : ''}`}>
    <header className="cc-head">
      <Brand />
      <button className="cc-audio" aria-label="Musik latar" aria-pressed={audio.music} onClick={audio.toggleMusic}>♫</button>
      <button className="cc-audio" aria-label="Efek suara" aria-pressed={audio.effects} onClick={audio.toggleEffects}>{audio.effects ? '🔊' : '🔇'}</button>
    </header>

    {state && <nav className="cc-room-meta" aria-label="Ruang bermain">
      <span className="cc-room-name"><span className={`cc-status-dot${online ? ' connected' : ''}`} aria-hidden="true" />{state.name}</span>
      <button className="cc-link" onClick={() => { setKick(null); setPanel('players'); }}>{state.players.length} / 15 pemain ›</button>
    </nav>}

    {!online && <div className="cc-network" role="status">
      <span aria-hidden="true">↻</span> {showConnectionError && room.failure ? room.failure : connectionText}
      {(connection === 'replaced' || connection === 'room-full' || connection === 'reconnecting') && <button className="cc-link" onClick={room.retry}>
        {connection === 'replaced' ? 'Gunakan tab ini' : 'Coba lagi'}
      </button>}
      {connection === 'failed' && <a className="cc-link" href="/">Kembali ke beranda</a>}
      {connection === 'name-taken' && <a className="cc-link" href={previousInvite(sessionId)}>Gabung kembali</a>}
      {connection === 'signed-out' && <a className="cc-link" href={'/masuk?next=' + encodeURIComponent(location.pathname)}>Masuk</a>}
    </div>}
    {online && room.failure && <div className="cc-network" role="alert"><span aria-hidden="true">!</span> {room.failure}</div>}
    {pauseText && online && <div className="cc-network" role="status"><span aria-hidden="true">Ⅱ</span> {pauseText}</div>}

    {isPlaying ? <>
      <div className="cc-turn" aria-live="polite">
        <h1>{active ? `Giliran ${active.name}!` : 'Menunggu pemain…'}</h1>
        <small>{transitioning ? 'Mengambil kartu…' : subtitle(state, me, active, next)}</small>
      </div>
      <Card
        key={cardKey}
        card={state.card}
        drawable={canAct && action.action === 'draw'}
        onDraw={drawWithFocus}
        serverNow={serverNow}
        clockRevision={clockRevision}
        reduced={reduced}
        onRevealStart={(lead, duration, useReduced) => audio.audio.draw(lead, duration, useReduced)}
        onRevealEnd={() => setSettledKey(cardKey)}
      />
      <div className="cc-reactions" aria-label="Kirim reaksi">
        {reactions.map((emoji, index) => <button
          key={emoji}
          onClick={() => { if (send('react', { emoji })) audio.audio.cue(830); }}
          aria-label={`Reaksi ${reactionLabels[index]}`}
          disabled={!online}
        >{emoji}</button>)}
        <div className="cc-reaction-layer" aria-hidden="true" ref={reactionLayer} />
      </div>
      <button ref={actionButton} className="cc-primary" disabled={!canAct} onClick={event => {
        if (action.action === 'draw') drawWithFocus(event.detail === 0);
        else if (action.action) perform(action.action);
      }}>
        {transitioning || pending.includes('draw') ? 'Mengambil kartu…' : action.text}
      </button>
    </> : state ? <>
      <div className="cc-lobby">
        <span className="cc-lobby-art"><Chick /></span>
        <h1>Lobi {state.name}</h1>
        <p>{state.canStart
          ? host ? 'Semuanya siap? Mulai saat teman-teman sudah berkumpul.' : 'Host akan memulai permainan.'
          : 'Permainan bisa dimulai setelah dua pemain terhubung.'}</p>
        <PlayerList players={state.players} activeId={null} me={me} canKick={false} onKick={() => undefined} />
      </div>
      {host && <button className="cc-primary" disabled={!canAct} onClick={() => perform('start')}>Mulai</button>}
      {host && <button className="cc-invite-action" onClick={() => setPanel('invite')} disabled={!invite}>Bagikan undangan</button>}
    </> : <div className="cc-loading" aria-hidden="true"><Chick /></div>}

    {state && <footer className="cc-game-footer">
      {host ? isPlaying ? <button className="cc-link" onClick={() => setPanel('invite')} disabled={!invite}>Undangan</button> : <span />
        : state.access === 'public' ? <button className="cc-link" onClick={() => setPanel('report')}>Laporkan ruang</button> : <span />}
      <span>{host ? 'Host' : ''}</span>
      {host ? <button className="cc-link" onClick={() => setPanel('close')} disabled={!online || transitioning}>Tutup ruang</button>
        : <button className="cc-link" onClick={() => setPanel('leave')} disabled={!online}>Keluar</button>}
    </footer>}

    {panel === 'players' && state && <Dialog
      title={kick ? `Keluarkan ${kick.name}?` : 'Urutan pemain'}
      className="cc-dialog"
      onClose={closePanel}
    >
      {kick ? <>
        <p>Kursinya akan dilepas dan urutan giliran akan disesuaikan.</p>
        <div className="cc-dialog-actions">
          <button autoFocus onClick={() => setKick(null)}>Batal</button>
          <button className="cc-primary" disabled={!online || pending.includes('kick')} onClick={() => {
            if (perform('kick', kick.id)) setKick(null);
          }}>Keluarkan</button>
        </div>
      </> : <>
        <PlayerList players={state.players} activeId={state.activeId} me={me} canKick={host && online} onKick={setKick} />
        <div className="cc-dialog-actions"><button onClick={closePanel}>Kembali</button></div>
      </>}
    </Dialog>}

    {panel === 'invite' && invite && <Dialog title="Undang teman" className="cc-dialog" onClose={closePanel}>
      <label htmlFor="cc-invite-code">Kode sesi</label>
      <input id="cc-invite-code" className="cc-invite-code" value={invite} readOnly onFocus={event => event.target.select()} />
      <label htmlFor="cc-invite-link">Tautan undangan</label>
      <input id="cc-invite-link" value={url} readOnly onFocus={event => event.target.select()} />
      <p role="status">{copied}</p>
      <div className="cc-dialog-actions">
        <button onClick={() => void copyInvite(invite)}>Salin kode</button>
        <button className="cc-primary" onClick={() => void copyInvite(url)}>Salin tautan</button>
      </div>
      <p>Ganti kode untuk mencabut tautan undangan lama.</p>
      {room.failure && <p role="alert">! {room.failure}</p>}
      <div className="cc-dialog-actions">
        <button onClick={closePanel}>Kembali</button>
        <button onClick={() => perform('rotate')} disabled={!online || pending.includes('rotate')}>Ganti kode</button>
      </div>
    </Dialog>}

    {(panel === 'close' || panel === 'leave') && <Dialog title={panel === 'close' ? 'Tutup ruang?' : 'Keluar dari ruang?'} className="cc-dialog" onClose={closePanel}>
      <p>{panel === 'close' ? 'Semua tamu akan keluar dan tautan undangan berhenti berlaku. Koleksi kartu tetap tersimpan di Ruangku.'
        : 'Kursimu akan dilepas dan temanmu bisa melanjutkan permainan.'}</p>
      {room.failure && <p role="alert">! {room.failure}</p>}
      <div className="cc-dialog-actions">
        <button onClick={closePanel}>Batal</button>
        <button className="cc-primary" disabled={!online || pending.includes(panel)} onClick={() => perform(panel)}>
          {panel === 'close' ? 'Tutup ruang' : 'Keluar'}
        </button>
      </div>
    </Dialog>}

    {panel === 'report' && <Dialog title="Laporkan ruang" className="cc-dialog" onClose={closePanel}>
      {reportState === 'done' ? <>
        <p role="status">✓ Laporan diterima. Terima kasih.</p>
        <div className="cc-dialog-actions"><button onClick={closePanel}>Kembali</button></div>
      </> : <form onSubmit={sendReport}>
        <label htmlFor="cc-report">Alasan pelaporan</label>
        <textarea id="cc-report" value={report} onChange={event => setReport(event.target.value)} minLength={3} maxLength={500} required rows={4} />
        {reportError && <p role="alert">! {reportError}</p>}
        <div className="cc-dialog-actions">
          <button type="button" onClick={closePanel}>Batal</button>
          <button className="cc-primary" disabled={reportState === 'sending'}>{reportState === 'sending' ? 'Mengirim…' : 'Kirim laporan'}</button>
        </div>
      </form>}
    </Dialog>}
  </main>;
}
