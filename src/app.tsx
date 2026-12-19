import {useEffect, useRef, useState} from 'react';
import type {FormEvent, ReactNode} from 'react';
import {api, ApiError, json, message} from './api';
import type {Invite, PublicRoom, Room, User} from './api';
import {Brand, Chick, Dialog, Failure} from './ui';
import {Editor} from './editor';
import Game from './game/Game';

const AVATARS = ['🐥', '🐱', '🐰', '🐻', '🦊', '🐼', '🐸', '🐨'];
const AVATAR_NAMES = ['Ayam', 'Kucing', 'Kelinci', 'Beruang', 'Rubah', 'Panda', 'Katak', 'Koala'];

function Shell({children}: {children: ReactNode}) {
  return <div className="shell">
    <header className="site-header"><Brand /><nav aria-label="Navigasi utama"><a href="/jelajahi">Jelajahi</a><a href="/ruangku">Ruangku</a></nav></header>
    {children}
  </div>;
}

function JoinCode({compact = false}: {compact?: boolean}) {
  const [code, setCode] = useState('');
  return <form className={compact ? 'join-code compact' : 'join-code'} onSubmit={event => {
    event.preventDefault();
    location.assign('/gabung/' + encodeURIComponent(code.trim().toUpperCase()));
  }}>
    <label htmlFor="join-code">Punya kode ruang?</label>
    <div className="inline-form">
      <input id="join-code" placeholder="Kode undangan" autoCapitalize="characters" autoComplete="off" required maxLength={32} value={code} onChange={event => setCode(event.target.value)} />
      <button type="submit">Gabung</button>
    </div>
  </form>;
}

function Home() {
  return <Shell><main className="home">
    <div className="hero-content">
      <h1>Satu kartu,<br />banyak cerita.</h1>
      <p>Tarik satu pertanyaan dan dengarkan cerita temanmu. Main bareng 2–15 orang lewat HP.</p>
      <div className="hero-actions">
        <a className="button primary" href="/buat">Buat ruang <span aria-hidden="true">↗</span></a>
        <a className="text-link" href="/demo.html">Coba demo</a>
      </div>
      <JoinCode />
    </div>
    <div className="hero-art" aria-hidden="true">
      <span className="hero-star left">✦</span><span className="hero-star right">✦</span>
      <div className="hero-pile pink" /><div className="hero-pile yellow" />
      <div className="hero-card"><div aria-hidden="true">✦　♡　✦</div><Chick /><div>Cericuit</div></div>
    </div>
  </main></Shell>;
}

function Explore() {
  const [rooms, setRooms] = useState<PublicRoom[] | null>(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(false);
  const search = useRef(query);
  search.current = query;
  useEffect(() => {
    const abort = new AbortController();
    setError(''); setRooms(null); setCursor(null); setLoading(true);
    const timer = setTimeout(() => {
      api<{rooms: PublicRoom[]; nextCursor: string | null}>('/explore?' + new URLSearchParams({q: query.trim()}), {signal: abort.signal})
        .then(result => {setRooms(result.rooms); setCursor(result.nextCursor);})
        .catch(e => {if (!abort.signal.aborted) setError(message(e));})
        .finally(() => {if (!abort.signal.aborted) setLoading(false);});
    }, query ? 250 : 0);
    return () => {clearTimeout(timer); abort.abort();};
  }, [query, attempt]);
  async function more() {
    if (!cursor) return;
    setLoading(true); setError('');
    try {
      const result = await api<{rooms: PublicRoom[]; nextCursor: string | null}>('/explore?' + new URLSearchParams({q: query.trim(), cursor}));
      if (search.current === query) {
        setRooms(current => [...(current ?? []), ...result.rooms]);
        setCursor(result.nextCursor);
      }
    } catch (e) {if (search.current === query) setError(message(e));}
    finally {if (search.current === query) setLoading(false);}
  }
  return <Shell><main className="page">
    <h1>Jelajahi ruang</h1>
    <JoinCode compact />
    <label className="field">Cari ruang publik<input type="search" value={query} maxLength={80} onChange={event => setQuery(event.target.value)} placeholder="Nama ruang" /></label>
    <Failure error={error} />
    {error && <button onClick={() => cursor ? void more() : setAttempt(value => value + 1)}>Coba lagi</button>}
    {!rooms && !error && <p role="status">Mencari ruang…</p>}
    {rooms?.length === 0 && <div className="empty"><Chick /><p>{query ? 'Ruang yang kamu cari belum ditemukan.' : 'Belum ada ruang publik yang aktif.'}</p><a className="button" href="/buat">Buat ruang</a></div>}
    <ul className="room-list">
      {rooms?.map(room => <li className="panel list-item" key={room.id}>
        <div><h2>{room.name}</h2><p>{room.occupied} / 15 pemain · {room.status === 'lobby' ? 'Di lobi' : 'Sedang bermain'}</p></div>
        <a className="button" href={'/gabung/' + room.code}>Lihat ruang<span className="sr-only"> {room.name}</span></a>
      </li>)}
    </ul>
    {cursor && <button className="load-more" disabled={loading} onClick={() => void more()}>{loading ? 'Memuat…' : 'Lihat ruang lainnya'}</button>}
  </main></Shell>;
}

function Login() {
  const [email, setEmail] = useState('');
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const params = new URLSearchParams(location.search);
  const [error, setError] = useState(params.has('error') ? 'Tautan masuk sudah dipakai atau kedaluwarsa. Minta tautan baru.' : '');
  const next = params.get('next') ?? '/ruangku';
  async function submit(event: FormEvent) {
    event.preventDefault();
    setSending(true); setError('');
    try {
      await api('/auth/link', json('POST', {email: email.trim(), next}));
      setSent(true);
    } catch (e) { setError(message(e)); }
    finally { setSending(false); }
  }
  return <Shell><main className="page page-narrow">
    <div className="panel form-panel"><Chick className="form-cuit" /><h1>{sent ? 'Periksa emailmu!' : 'Masuk ke Cericuit'}</h1>
      {sent ? <><p role="status">Tautan masuk dikirim ke <strong>{email}</strong>. Buka tautan di email untuk melanjutkan.</p>
        <button onClick={() => {setSent(false); setEmail('');}}>Pakai alamat lain</button></>
        : <form onSubmit={submit}><p>Gunakan tautan email sekali pakai untuk menyimpan ruang dan koleksi.</p>
          <label className="field">Alamat email<input autoComplete="email" value={email} onChange={event => setEmail(event.target.value)} type="email" required maxLength={254} /></label>
          <Failure error={error} /><button className="primary" disabled={sending}>{sending ? 'Mengirim…' : 'Kirim tautan masuk'}</button>
        </form>}
    </div>
  </main></Shell>;
}

function Join({code}: {code: string}) {
  const [invite, setInvite] = useState<Invite>();
  const [name, setName] = useState('');
  const [avatar, setAvatar] = useState(AVATARS[0]);
  const [error, setError] = useState('');
  const [errorCode, setErrorCode] = useState('');
  const [loading, setLoading] = useState(true);
  const renaming = new URLSearchParams(location.search).get('rename') === '1';
  const endpoint = '/invites/' + encodeURIComponent(code);
  const capture = (e: unknown) => {setError(message(e)); setErrorCode(e instanceof ApiError ? e.code : '');};
  async function load() {
    setLoading(true); setError(''); setErrorCode('');
    try {setInvite(await api<Invite>(endpoint));}
    catch (e) {setInvite(undefined); capture(e);}
    finally {setLoading(false);}
  }
  useEffect(() => {void load();}, [code]);
  async function submit(event: FormEvent) {
    event.preventDefault();
    const displayName = name.trim().replace(/\s+/gu, ' ');
    if ([...displayName].length < 2 || [...displayName].length > 24) {setError('Nama harus 2–24 karakter.'); return;}
    setLoading(true); setError(''); setErrorCode('');
    try {
      const result = await api<{id: string}>(endpoint + '/join', json('POST', {name: displayName, avatar}));
      try { sessionStorage.setItem('cericuit.join.' + result.id, '/gabung/' + code); } catch {}
      location.assign('/s/' + result.id);
    } catch (e) {capture(e);}
    finally {setLoading(false);}
  }
  const full = (invite?.occupied ?? 0) >= 15 || /full/i.test(errorCode);
  return <Shell><main className="page page-narrow"><div className="panel form-panel">
    <Chick className="form-cuit" />
    <h1>{invite?.status === 'closed' || /closed/i.test(errorCode) ? 'Sesi sudah selesai' : invite?.name ?? 'Gabung ruang'}</h1>
    <Failure error={error} />
    {invite?.status !== 'closed' && (invite?.member && !renaming ? <a className="button primary" href={'/s/' + invite.id}>Kembali ke sesi</a> :
      full ? <><p>Semua kursi terisi.</p><button onClick={() => void load()} disabled={loading}>Coba lagi</button></> :
      invite && <form onSubmit={submit}>
        <p>{invite.occupied} / 15 pemain</p>
        <label className="field">Nama panggilan<input required minLength={2} maxLength={96} autoComplete="nickname" value={name} onChange={event => setName(event.target.value)} /></label>
        <fieldset className="avatar-field"><legend>Pilih avatar</legend><div className="avatars">
          {AVATARS.map((icon, index) => <label key={icon} className="avatar-option"><input type="radio" name="avatar" checked={avatar === icon} onChange={() => setAvatar(icon)} aria-label={AVATAR_NAMES[index]} /><span aria-hidden="true">{icon}</span></label>)}
        </div></fieldset>
        <button className="primary" disabled={loading}>{loading ? 'Menggabungkan…' : 'Gabung'}</button>
      </form>)}
    {loading && !invite && <p role="status">Mencari ruang…</p>}
    {!loading && !invite && <a className="text-link" href="/jelajahi">Kembali ke Jelajahi</a>}
  </div></main></Shell>;
}

function Library({user}: {user: User}) {
  const [rooms, setRooms] = useState<Array<Room & {saved: boolean}>>();
  const [pending, setPending] = useState('');
  const [confirmation, setConfirmation] = useState<Room | 'account'>();
  const [error, setError] = useState('');
  const load = () => {
    setError('');
    api<{rooms: Array<Room & {saved: boolean}>}>('/rooms').then(result => setRooms(result.rooms)).catch(e => setError(message(e)));
  };
  useEffect(load, []);
  async function act(id: string, work: () => Promise<unknown>) {
    setPending(id); setError('');
    try {await work();}
    catch (e) {setError(message(e));}
    finally {setPending('');}
  }
  return <Shell><main className="page">
    <div className="page-title"><div><h1>Ruangku</h1><p>{user.avatar} {user.name}</p></div><a className="button primary" href="/buat">Buat ruang</a></div>
    <Failure error={error} />
    {!rooms && (error ? <button onClick={load}>Coba lagi</button> : <p role="status">Memuat ruang…</p>)}
    {rooms?.length === 0 && <div className="empty"><Chick /><p>Ruang dan koleksi yang kamu simpan akan muncul di sini.</p></div>}
    <ul className="room-list">{rooms?.map(room => <li className="panel list-item library-item" key={room.id}>
      <div><h2>{room.name || 'Ruang baru'}</h2><p>{room.collectionName || 'Koleksi baru'} · {room.access === 'public' ? 'Publik' : 'Privat'}{room.saved ? '' : ' · Draf'}</p></div>
      <div className="item-actions">
        {room.active ? <a className="button primary" href={'/s/' + room.active.id}>Masuk sesi</a>
          : room.saved && <button className="primary" disabled={!!pending} onClick={() => void act(room.id, async () => {
            const session = await api<{id: string}>('/rooms/' + room.id + '/reopen', {method: 'POST'});
            location.assign('/s/' + session.id);
          })}>{pending === room.id ? 'Membuka…' : 'Buka lagi'}</button>}
        <a className="button" href={'/ruangku/' + room.id}>Edit<span className="sr-only"> {room.name}</span></a>
        {!room.active && <button className="text-link" onClick={() => setConfirmation(room)}>Hapus<span className="sr-only"> {room.name}</span></button>}
      </div>
    </li>)}</ul>
    <details className="account-panel"><summary>Akun</summary>
      <p>{user.email}</p><div className="item-actions">
        <button disabled={!!pending} onClick={() => void act('logout', async () => {
          await api('/auth/logout', {method: 'POST'}); location.assign('/');
        })}>Keluar akun</button>
        <button className="text-link" onClick={() => setConfirmation('account')}>Hapus akun dan data</button>
      </div>
    </details>
    {confirmation && <Dialog title={confirmation === 'account' ? 'Hapus akun dan data?' : 'Hapus ruang?'} onClose={() => !pending && setConfirmation(undefined)}>
      <p>{confirmation === 'account' ? 'Akun, koleksi, dan ruang milikmu akan dihapus. Sesi aktif akan berakhir untuk semua pemain.' : 'Ruang dan riwayat sesinya akan dihapus. Koleksi tetap tersimpan.'}</p>
      <Failure error={error} />
      <div className="item-actions"><button disabled={!!pending} onClick={() => setConfirmation(undefined)}>Kembali</button>
        <button disabled={!!pending} className="primary" onClick={() => void act('delete', async () => {
          const account = confirmation === 'account';
          await api(account ? '/me' : '/rooms/' + confirmation.id, {method: 'DELETE'});
          if (account) location.assign('/');
          else { setConfirmation(undefined); load(); }
        })}>{pending === 'delete' ? 'Menghapus…' : 'Ya, hapus'}</button>
      </div>
    </Dialog>}
  </main></Shell>;
}

function Thanks() {
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  return <Shell><main className="page page-narrow"><div className="panel form-panel"><Chick className="form-cuit" />
    <h1>Sampai ketemu lagi!</h1><p>Terima kasih sudah berbagi cerita.</p>
    <a href="/" className="button primary">Kembali ke beranda</a>
    <button className="text-link" onClick={async () => {
      try {await api('/guest', {method: 'DELETE'}); setNotice('Data tamu telah dihapus.'); setError('');}
      catch (e) {setError(message(e));}
    }}>Hapus data tamu</button><p role="status">{notice}</p><Failure error={error} />
  </div></main></Shell>;
}

function HostPages({path}: {path: string}) {
  const [user, setUser] = useState<User>();
  const [error, setError] = useState('');
  const load = () => {
    setError('');
    api<{user: User | null}>('/me').then(result => {
      if (!result.user) location.replace('/masuk?next=' + encodeURIComponent(path));
      else setUser(result.user);
    }).catch(e => setError(message(e)));
  };
  useEffect(load, [path]);
  if (!user) return <Shell><main className="page"><Failure error={error} />{error ? <button onClick={load}>Coba lagi</button> : <p role="status">Memuat akun…</p>}</main></Shell>;
  if (path === '/ruangku') return <Library user={user} />;
  return <Shell><Editor id={path.startsWith('/ruangku/') ? path.slice('/ruangku/'.length) : undefined} /></Shell>;
}

export function App() {
  const path = location.pathname.replace(/\/$/, '') || '/';
  if (path === '/') return <Home />;
  if (path === '/jelajahi') return <Explore />;
  if (path === '/masuk') return <Login />;
  if (path === '/terima-kasih') return <Thanks />;
  if (path === '/ruangku' || path === '/buat' || /^\/ruangku\/[\w-]+$/.test(path)) return <HostPages path={path} />;
  if (/^\/gabung\/[\w-]+$/.test(path)) return <Join code={path.split('/')[2]} />;
  if (/^\/s\/[\w-]+$/.test(path)) return <Game sessionId={path.split('/')[2]} onClosed={host => location.replace(host ? '/ruangku' : '/terima-kasih')} onExit={() => location.replace('/terima-kasih')} />;
  return <Shell><main className="page"><h1>Halaman belum ditemukan</h1><a className="button" href="/">Kembali ke beranda</a></main></Shell>;
}
