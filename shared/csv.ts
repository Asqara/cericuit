export const CARD_LIMIT = 500;
export const QUESTION_LIMIT = 240;
export const CSV_LIMIT = 1_048_576;
export const CSV_SAMPLE = '\uFEFFpertanyaan,kategori\r\n"Kalau libur besok, mau ke mana?",Santai\r\nApa jajanan favoritmu waktu kecil?,Nostalgia\r\n';

type Row = {line: number; cells: string[]};
type Card = {text: string; category?: string};
export type CsvIssue = {line: number; type: 'duplicate' | 'invalid'; note: string};
export type CsvPreview = {valid: Card[]; issues: CsvIssue[]; duplicates: number; invalid: number};

function parseRows(source: string): Row[] {
  const csv = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const rows: Row[] = [];
  let line = 1, rowLine = 1, field = '', cells: string[] = [];
  let quoted = false, afterQuote = false;
  function endField() {
    cells.push(field);
    field = '';
    afterQuote = false;
  }
  function endRow() {
    endField();
    rows.push({line: rowLine, cells});
    cells = [];
    rowLine = line + 1;
  }
  for (let i = 0; i < csv.length; i++) {
    const char = csv[i];
    if (quoted) {
      if (char === '"' && csv[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
        afterQuote = true;
      } else {
        field += char;
      }
    } else if (char === ',') {
      endField();
    } else if (char === '\n') {
      endRow();
    } else if (char === '"' && !field && !afterQuote) {
      quoted = true;
    } else if (afterQuote || char === '"') {
      throw new Error(`Format tanda kutip keliru pada baris ${line}.`);
    } else {
      field += char;
    }
    if (char === '\n') line++;
  }
  if (quoted) throw new Error(`Tanda kutip pada baris ${rowLine} belum ditutup.`);
  if (field || afterQuote || cells.length) endRow();
  return rows;
}

export function questionKey(text: string): string {
  return text.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('id');
}

export function previewCsv(source: string, existing: Card[]): CsvPreview {
  if (source.includes('\0')) throw new Error('Berkas harus berupa CSV UTF-8.');
  const [header, ...rows] = parseRows(source);
  const columns = header?.cells.map(cell => cell.trim().toLowerCase()) ?? [];
  const question = columns.indexOf('pertanyaan');
  const category = columns.indexOf('kategori');
  if (question === -1) throw new Error('Kolom wajib “pertanyaan” belum ada. Gunakan pemisah koma.');
  if (new Set(columns).size !== columns.length) throw new Error('Nama kolom pada baris pertama harus unik.');
  const used = new Set(existing.map(card => questionKey(card.text)));
  const result: CsvPreview = {valid: [], issues: [], duplicates: 0, invalid: 0};
  for (const {line, cells} of rows) {
    const text = cells[question]?.trim() ?? '';
    const label = cells[category]?.trim() ?? '';
    let note = '';
    if (cells.length !== columns.length) note = 'Jumlah kolom berbeda dari judul.';
    else if (!text || [...text].length > QUESTION_LIMIT) note = 'Pertanyaan harus 1–240 karakter.';
    else if ([...label].length > 60) note = 'Kategori maksimal 60 karakter.';
    else if (/\p{Cc}/u.test(label)) note = 'Kategori harus ditulis dalam satu baris tanpa karakter kontrol.';
    const key = questionKey(text);
    if (!note && used.has(key)) {
      result.issues.push({line, type: 'duplicate', note: 'Pertanyaan duplikat.'});
      result.duplicates++;
      continue;
    }
    if (!note && existing.length + result.valid.length >= CARD_LIMIT) note = 'Koleksi sudah mencapai batas 500 kartu.';
    if (note) {
      result.issues.push({line, type: 'invalid', note});
      result.invalid++;
      continue;
    }
    used.add(key);
    result.valid.push(label ? {text, category: label} : {text});
  }
  if (!rows.length) throw new Error('CSV hanya berisi judul kolom. Tambahkan minimal satu pertanyaan.');
  return result;
}
