// Export a list (or everything) as a CSV or Excel file.
import writeXlsxFile from 'write-excel-file/browser';
import { priceUsd, priceEur } from './scryfall.js';

const COLUMNS = [
  ['Location', (e) => e.listName],
  ['Name', (e) => e.name],
  ['Commander', (e) => (e.isCommander ? 'Yes' : '')],
  ['Type', (e) => e.typeLine],
  ['Set', (e) => e.setName],
  ['Set Code', (e) => e.set],
  ['Collector Number', (e) => e.collectorNumber],
  ['Rarity', (e) => e.rarity],
  ['Finish', (e) => e.finish],
  ['Quantity', (e) => e.qty],
  ['Price USD (each)', (e) => priceUsd(e.prices, e.finish)],
  ['Total USD', (e) => { const p = priceUsd(e.prices, e.finish); return p == null ? null : round(p * e.qty); }],
  ['Price EUR (each)', (e) => priceEur(e.prices, e.finish)],
  ['Prices As Of', (e) => (e.pricesUpdatedAt || '').slice(0, 10)],
  ['Added', (e) => (e.addedAt || '').slice(0, 10)],
  ['Scryfall ID', (e) => e.scryfallId],
  ['Scryfall Link', (e) => e.scryfallUri],
];

const round = (n) => Math.round(n * 100) / 100;

export function toCsv(entries) {
  const esc = (v) => {
    if (v == null) return '';
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const rows = [COLUMNS.map((c) => c[0]), ...entries.map((e) => COLUMNS.map((c) => c[1](e)))];
  return '﻿' + rows.map((r) => r.map(esc).join(',')).join('\r\n');
}

export async function toXlsxBlob(entries) {
  const header = COLUMNS.map(([name]) => ({ value: name, fontWeight: 'bold' }));
  const rows = entries.map((e) =>
    COLUMNS.map(([, get]) => {
      const v = get(e);
      if (v == null || v === '') return null;
      if (typeof v === 'number') return { type: Number, value: v };
      return { type: String, value: String(v) };
    }),
  );
  return writeXlsxFile([header, ...rows], {
    columns: COLUMNS.map(([name]) => ({ width: Math.max(10, name.length + 2) })),
    sheet: 'Cards',
  }).toBlob();
}

/** Hand a file to the user: the iPhone share sheet when available (Save to Files, AirDrop, Mail), else a download. */
export async function deliver(blob, filename) {
  const file = new File([blob], filename, { type: blob.type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: filename });
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
