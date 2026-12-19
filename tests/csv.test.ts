import assert from 'node:assert/strict';
import test from 'node:test';
import {CSV_SAMPLE, previewCsv} from '../shared/csv.js';

test('CSV reads BOM, commas, quotes, categories and multiline questions', () => {
  assert.equal(previewCsv(CSV_SAMPLE, []).valid.length, 2);
  const result = previewCsv('\uFEFFpertanyaan,kategori\r\n"Baris satu, ""ya""?\r\nBaris dua",Santai\r\n"   ",kosong', []);
  assert.deepEqual(result.valid, [{text: 'Baris satu, "ya"?\nBaris dua', category: 'Santai'}]);
  assert.equal(result.issues[0].line, 4);
});

test('CSV detects normalized duplicates and preserves original cards', () => {
  const existing = [{text: 'Jajanan   favorit?'}];
  const result = previewCsv('pertanyaan\njajanan favorit?\nHal baru?\nHAL BARU?\nA'.replace(/\\n/g, '\n'), existing);
  assert.deepEqual(result.valid, [{text: 'Hal baru?'}, {text: 'A'}]);
  assert.equal(result.duplicates, 2);
  assert.equal(existing.length, 1);
});

test('CSV rejects syntax errors and missing required column', () => {
  assert.throws(() => previewCsv('kategori\nFavorit', []), /Kolom wajib/);
  assert.throws(() => previewCsv('pertanyaan\n"belum tutup', []), /baris 2/);
  const full = Array.from({length: 500}, (_, i) => ({text: String(i)}));
  assert.equal(previewCsv('pertanyaan\nBaru', full).valid.length, 0);
  assert.equal(previewCsv('pertanyaan\n' + 'a'.repeat(241), []).invalid, 1);
});

test('CSV rejects control characters in categories before saving', () => {
  const result = previewCsv('pertanyaan,kategori\nBisa?,"Baris pertama\nbaris kedua"\nSudah?,Cerita', []);
  assert.deepEqual(result.valid, [{text: 'Sudah?', category: 'Cerita'}]);
  assert.equal(result.invalid, 1);
  assert.deepEqual(result.issues.map(issue => issue.line), [2]);
});
