import {useEffect, useRef, useState} from 'react';
import {api, ApiError, json, message} from './api';
import type {CardInput, Collection, Draft, RoomDraft} from './api';
import {Chick, Dialog, Failure} from './ui';
import {CARD_LIMIT, CSV_LIMIT, previewCsv} from '../shared/csv';
import type {CsvPreview} from '../shared/csv';

type SaveState = 'saved' | 'pending' | 'error';
type Row = CardInput & {key: number};
type Editable = Omit<Draft, 'cards'> & {cards: Row[]};

function CsvImport({existing, onClose, onAdd}: {existing: CardInput[]; onClose: () => void; onAdd: (cards: CardInput[]) => void}) {
  const [file, setFile] = useState<File>();
  const [preview, setPreview] = useState<CsvPreview>();
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  async function read() {
    if (!file) return;
    setError(''); setPreview(undefined); setReading(true);
    try {
      if (file.size > CSV_LIMIT) throw new Error('Ukuran CSV maksimal 1 MB.');
      let source: string;
      const bytes = await file.arrayBuffer();
      try { source = new TextDecoder('utf-8', {fatal: true}).decode(bytes); }
      catch { throw new Error('Simpan ulang berkas dengan encoding UTF-8.'); }
      setPreview(previewCsv(source, existing));
    } catch (e) {setError(message(e));}
    finally {setReading(false);}
  }
  return <Dialog title="Impor CSV" onClose={onClose}>
    <p>Gunakan UTF-8 dan pemisah koma. Sertakan kolom <strong>pertanyaan</strong> dan, bila perlu, <strong>kategori</strong>.</p>
    <a className="text-link" href="/contoh-cericuit.csv" download>Unduh contoh CSV</a>
    <label className="field">Berkas CSV (maksimal 1 MB)<input type="file" accept=".csv,text/csv" onChange={event => {
      setFile(event.target.files?.[0]); setPreview(undefined); setError('');
    }} /></label>
    <Failure error={error} />
    {preview && <section aria-label="Pratinjau CSV" className="csv-preview">
      <p role="status">{preview.valid.length} valid · {preview.duplicates} duplikat · {preview.invalid} bermasalah</p>
      {!!preview.issues.length && <ul>{preview.issues.map(issue => <li key={issue.line}>Baris {issue.line}. {issue.note}</li>)}</ul>}
      {!!preview.valid.length && <ol>{preview.valid.map((card, index) => <li key={index}>{card.text}{card.category && <small> · {card.category}</small>}</li>)}</ol>}
    </section>}
    <div className="item-actions"><button onClick={onClose}>Batal</button>
      {preview ? <button className="primary" disabled={!preview.valid.length} onClick={() => onAdd(preview.valid)}>Tambahkan yang valid</button>
        : <button className="primary" disabled={!file || reading} onClick={() => void read()}>{reading ? 'Membaca…' : 'Lihat pratinjau'}</button>}
    </div>
  </Dialog>;
}

function RoomForm({loaded, collections}: {loaded: RoomDraft; collections: Collection[]}) {
  const counter = useRef(0);
  const normalize = (cards: CardInput[]) => cards.map(card => ({...card, key: counter.current++}));
  const [draft, setDraft] = useState<Editable>(() => ({...loaded.draft, cards: normalize(loaded.draft.cards)}));
  const [removed, setRemoved] = useState<{card: Row; index: number}>();
  const [saveState, setSaveState] = useState<SaveState>('saved');
  const [saveError, setSaveError] = useState('');
  const [formError, setFormError] = useState('');
  const [draftConflict, setDraftConflict] = useState(false);
  const [collectionConflict, setCollectionConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [noSession, setNoSession] = useState<boolean>(!!loaded.room.active);
  const [focusCard, setFocusCard] = useState<number>();
  const revision = useRef(loaded.revision);
  const latest = useRef(draft);
  const lastSaved = useRef(draft);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const endpoint = '/rooms/' + loaded.room.id;

  function payload(value: Editable) {
    return {...value, cards: value.cards.map(({text, category}) => ({text, category})), revision: revision.current};
  }
  function autosave() {
    queue.current = queue.current.then(async () => {
      const value = latest.current;
      if (value === lastSaved.current) return;
      setSaveState('pending');
      try {
        const saved = await api<{revision: number}>(endpoint + '/draft', json('PUT', payload(value)));
        revision.current = saved.revision;
        lastSaved.current = value;
        setSaveError('');
        setDraftConflict(false);
        setSaveState(value === latest.current ? 'saved' : 'pending');
      } catch (e) {
        setSaveError(message(e));
        setDraftConflict(e instanceof ApiError && e.code === 'DRAFT_CONFLICT');
        setSaveState('error');
      }
    });
    return queue.current;
  }
  async function retryDraft() {
    if (draftConflict) {
      setSaveState('pending');
      try {
        const fresh = await api<RoomDraft>(endpoint);
        revision.current = fresh.revision;
      } catch (e) {
        setSaveState('error');
        setSaveError(message(e));
        return;
      }
    }
    await autosave();
  }
  function update(updateDraft: (state: Editable) => Editable) {
    const value = updateDraft(latest.current);
    latest.current = value;
    setDraft(value);
    setSaveState('pending');
    setFormError('');
    setCollectionConflict(false);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void autosave(), 800);
  }
  useEffect(() => {
    const leaving = (event: BeforeUnloadEvent) => {
      if (latest.current !== lastSaved.current) event.preventDefault();
    };
    window.addEventListener('beforeunload', leaving);
    return () => {
      clearTimeout(timer.current);
      window.removeEventListener('beforeunload', leaving);
    };
  }, []);
  useEffect(() => {
    if (focusCard !== undefined) document.getElementById('question-' + focusCard)?.focus();
  }, [focusCard]);

  function addCard() {
    const card = {key: counter.current++, text: ''};
    update(value => ({...value, cards: [...value.cards, card]}));
    setFocusCard(card.key);
  }
  function changeCard(index: number, change: Partial<CardInput>) {
    update(value => ({...value, cards: value.cards.map((card, i) => i === index ? {...card, ...change} : card)}));
  }
  function moveCard(index: number, direction: number) {
    update(value => {
      const cards = [...value.cards];
      const target = index + direction;
      [cards[index], cards[target]] = [cards[target], cards[index]];
      return {...value, cards};
    });
  }
  function removeCard(index: number) {
    setRemoved({card: draft.cards[index], index});
    update(value => ({...value, cards: value.cards.filter((_, i) => i !== index)}));
  }
  function undo() {
    if (!removed || draft.cards.length >= CARD_LIMIT) return;
    update(value => {
      const cards = [...value.cards];
      cards.splice(removed.index, 0, removed.card);
      return {...value, cards};
    });
    setRemoved(undefined);
  }
  function selectCollection(id: string) {
    const collection = collections.find(item => item.id === id);
    setRemoved(undefined);
    if (collection) update(value => ({
      ...value, collectionId: collection.id, collectionVersion: collection.version, collectionName: collection.name, cards: normalize(collection.cards),
    }));
    else update(value => ({...value, collectionId: null, collectionVersion: undefined, collectionName: '', cards: []}));
  }
  async function save(open: boolean) {
    const value = latest.current;
    const names = [value.name, value.collectionName].map(name => [...name.trim()].length);
    if (names.some(length => length < 2 || length > 80)) {
      setFormError('Nama ruang dan koleksi harus 2–80 karakter.');
      return;
    }
    if (!value.cards.length || value.cards.some(card => !card.text.trim())) {
      setFormError('Isi semua pertanyaan dan sediakan minimal satu kartu.');
      return;
    }
    const invalidCard = value.cards.findIndex(card => [...card.text.trim()].length > 240 || [...(card.category ?? '').trim()].length > 60);
    if (invalidCard !== -1) {
      setFormError('Kartu ' + (invalidCard + 1) + ': pertanyaan maksimal 240 karakter dan kategori maksimal 60 karakter.');
      setFocusCard(value.cards[invalidCard].key);
      return;
    }
    clearTimeout(timer.current);
    setBusy(true); setFormError('');
    try {
      await queue.current;
      if (open) {
        const session = await api<{id: string}>(endpoint + '/open', json('POST', payload(value)));
        lastSaved.current = value;
        location.assign('/s/' + session.id);
      } else {
        // Reload the canonical revision and owned collection after saving.
        await api(endpoint, json('PUT', payload(value)));
        lastSaved.current = value;
        location.assign('/ruangku');
      }
    } catch (e) {
      setFormError(message(e));
      setCollectionConflict(e instanceof ApiError && e.code === 'COLLECTION_CONFLICT');
      void autosave();
    } finally {setBusy(false);}
  }

  return <main className="page editor-page">
    <div className="editor-title"><a className="text-link" href="/ruangku">‹ Ruangku</a><h1>{loaded.room.saved ? 'Edit ruang' : 'Buat ruang'}</h1><span className="save-status" role="status">{saveState === 'saved' ? '✓ Tersimpan' : saveState === 'pending' ? 'Menyimpan…' : 'Draf belum tersimpan'}</span></div>
    <form className="editor-form" onSubmit={event => {event.preventDefault(); void save(!noSession);}}>
      <fieldset className="editor-fields" disabled={busy}>
        <section className="panel room-settings" aria-labelledby="settings-title">
          <h2 id="settings-title">Pengaturan ruang</h2>
          <label className="field">Nama ruang<input placeholder="Cerita Sore" required maxLength={160} value={draft.name} onChange={event => update(value => ({...value, name: event.target.value}))} /></label>
          <fieldset className="access-field"><legend>Akses ruang</legend><div className="segmented">
            <label><input type="radio" name="access" checked={draft.access === 'public'} onChange={() => update(value => ({...value, access: 'public'}))} />Publik</label>
            <label><input type="radio" name="access" checked={draft.access === 'private'} onChange={() => update(value => ({...value, access: 'private'}))} />Privat</label>
          </div></fieldset>
          <label className="field">Koleksi<select value={draft.collectionId ?? ''} onChange={event => selectCollection(event.target.value)}><option value="">Koleksi baru</option>{collections.map(collection => <option key={collection.id} value={collection.id}>{collection.name}</option>)}</select></label>
          <label className="field">Nama koleksi<input required maxLength={160} placeholder="Obrolan sore" value={draft.collectionName} onChange={event => update(value => ({...value, collectionName: event.target.value}))} /></label>
          <div className="editor-art" aria-hidden="true"><span>✦</span><Chick /><span>♡</span></div>
          {loaded.room.saved && <label className="check"><input type="checkbox" checked={noSession} onChange={event => setNoSession(event.target.checked)} />Simpan pengaturan tanpa membuka lobi</label>}
        </section>
        <section className="panel question-settings" aria-labelledby="questions-title">
          <div className="section-head"><h2 id="questions-title">Kartu pertanyaan</h2><button type="button" onClick={() => setImportOpen(true)}>↓ Impor CSV</button></div>
          <p className="muted card-count">{draft.cards.length} / {CARD_LIMIT} kartu</p>
          <ol className="editor-questions">
            {draft.cards.map((card, index) => <li key={card.key}>
              <div className="question-edit">
                <label className="field" htmlFor={'question-' + card.key}><span className="question-number" aria-hidden="true">{index + 1}.</span><span className="sr-only">Pertanyaan {index + 1}</span>
                  <textarea id={'question-' + card.key} rows={2} maxLength={480} required value={card.text} placeholder="Tulis pertanyaan" onChange={event => changeCard(index, {text: event.target.value})} />
                </label>
                <label className="field category-field">Kategori <small>(opsional)</small><input aria-label={'Kategori kartu ' + (index + 1)} value={card.category ?? ''} maxLength={120} onChange={event => changeCard(index, {category: event.target.value})} /></label>
              </div>
              <div className="question-actions">
                <button type="button" aria-label={'Naikkan kartu ' + (index + 1)} disabled={index === 0} onClick={() => moveCard(index, -1)}>↑</button>
                <button type="button" aria-label={'Turunkan kartu ' + (index + 1)} disabled={index === draft.cards.length - 1} onClick={() => moveCard(index, 1)}>↓</button>
                <button type="button" onClick={() => removeCard(index)}>Hapus<span className="sr-only"> kartu {index + 1}</span></button>
              </div>
            </li>)}
          </ol>
          {removed && <p className="notice" role="status">Kartu dihapus. <button disabled={draft.cards.length >= CARD_LIMIT} type="button" onClick={undo}>Urungkan</button></p>}
          <button type="button" className="add-card" disabled={draft.cards.length >= CARD_LIMIT} onClick={addCard}>＋ Tambah pertanyaan</button>
        </section>
      </fieldset>
      <div className="editor-submit">
        <Failure error={formError || saveError} />
        {saveState === 'error' && <button type="button" onClick={() => void retryDraft()}>{draftConflict ? 'Simpan draf dari tab ini' : 'Coba lagi'}</button>}
        {collectionConflict && <button type="button" onClick={() => update(value => ({
          ...value, collectionId: null, collectionVersion: undefined,
        }))}>Simpan sebagai koleksi baru</button>}
        <button className="primary" disabled={busy}>{busy ? 'Menyimpan…' : noSession ? 'Simpan perubahan' : 'Simpan dan buka ruang'}</button>
      </div>
    </form>
    {importOpen && <CsvImport existing={draft.cards} onClose={() => setImportOpen(false)} onAdd={cards => {
      update(value => ({...value, cards: [...value.cards, ...normalize(cards)]}));
      setImportOpen(false);
    }} />}
  </main>;
}

export function Editor({id}: {id?: string}) {
  const [loaded, setLoaded] = useState<{record: RoomDraft; collections: Collection[]}>();
  const [error, setError] = useState('');
  const load = () => {
    setError('');
    Promise.all([
      id ? api<RoomDraft>('/rooms/' + id) : api<RoomDraft>('/rooms', {method: 'POST'}).then(record => {
        history.replaceState(null, '', '/ruangku/' + record.room.id);
        return record;
      }),
      api<{collections: Collection[]}>('/collections'),
    ]).then(([record, {collections}]) => setLoaded({record, collections})).catch(e => setError(message(e)));
  };
  useEffect(load, [id]);
  if (!loaded) return <main className="page"><h1>Buat ruang</h1><Failure error={error} />
    {error ? <button onClick={load}>Coba lagi</button> : <p role="status">Memuat draf…</p>}
  </main>;
  return <RoomForm loaded={loaded.record} collections={loaded.collections} />;
}
