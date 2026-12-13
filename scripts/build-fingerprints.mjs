// Builds the art fingerprint list the app uses to recognize cards by picture.
// Runs weekly on GitHub (see .github/workflows/deploy.yml). Downloads Scryfall's list of every unique piece of
// card art, fetches each card's small image (only ones not fingerprinted before), and writes:
//   public/fp/fp.bin     one 28-byte fingerprint per card face, in order
//   public/fp/cards.json [name, set code, collector number] for each fingerprint, same order
// Then it checks itself: it blurs, shifts and re-lights a sample of the images the way a phone camera would,
// and reports how often the right card still comes out on top.
//
// Environment: FP_LIMIT=n processes only the first n cards (for a quick trial run).

import { mkdirSync, readFileSync, writeFileSync, existsSync, appendFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import sharp from 'sharp';
import { fingerprint, nearest, REF_W, REF_H, FP_BYTES } from '../src/fingerprint.js';

const UA = 'CardLedger/1.0 (personal card collection app)';
const CACHE_DIR = '.fp-cache';
const CACHE_FILE = `${CACHE_DIR}/fingerprints.json`;
const OUT_DIR = 'public/fp';
const LIMIT = Number(process.env.FP_LIMIT) || Infinity;
const SKIP_LAYOUTS = new Set(['art_series', 'token', 'double_faced_token', 'emblem', 'vanguard', 'scheme', 'planar']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchRetry(url, as = 'json') {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: as === 'json' ? 'application/json' : '*/*' } });
      if (res.status === 429) throw new Error('rate limited');
      if (!res.ok) throw new Error(`${res.status} for ${url}`);
      return as === 'json' ? await res.json() : Buffer.from(await res.arrayBuffer());
    } catch (err) {
      if (attempt >= 4) throw err;
      await sleep(1000 * attempt * attempt);
    }
  }
}

async function cardImageFingerprint(buf) {
  const { data, info } = await sharp(buf).resize(REF_W, REF_H, { fit: 'fill' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return fingerprint(data, info.width, info.height);
}

// ---------- 1. the list of unique artworks ----------
const bulk = await fetchRetry('https://api.scryfall.com/bulk-data');
const entry = bulk.data.find((b) => b.type === 'unique_artwork');
// The download address has been called download_uri; look for any field holding it, to cope with renames.
const downloadKey = Object.keys(entry).find((k) => /download/i.test(k) && typeof entry[k] === 'string' && entry[k].startsWith('http'));
console.log(`Bulk entry fields: ${Object.keys(entry).join(', ')}`);
if (!downloadKey) throw new Error('No download address in the bulk-data entry');
console.log(`Downloading ${entry.type} from ${entry[downloadKey]} (updated ${entry.updated_at})`);
// Either a plain JSON array or gzipped JSON Lines (one card per line), depending on the field.
let raw = await fetchRetry(entry[downloadKey], 'buffer');
if (raw[0] === 0x1f && raw[1] === 0x8b) raw = gunzipSync(raw);
const text = raw.toString('utf8').trim();
const cards = text.startsWith('[') ? JSON.parse(text) : text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
console.log(`${cards.length} artworks listed`);

const faces = [];
for (const c of cards) {
  if (c.digital || SKIP_LAYOUTS.has(c.layout) || c.set_type === 'token' || c.set_type === 'memorabilia') continue;
  const set = c.set.toUpperCase();
  if (c.image_uris && c.image_uris.small) {
    faces.push({ name: c.name, set, number: c.collector_number, img: c.image_uris.small });
  } else if (c.card_faces) {
    for (const f of c.card_faces) {
      if (f.image_uris && f.image_uris.small) faces.push({ name: f.name, set, number: c.collector_number, img: f.image_uris.small });
    }
  }
  if (faces.length >= LIMIT) break;
}
console.log(`${faces.length} card faces to fingerprint`);

// ---------- 2. fingerprints, reusing last week's where the image hasn't changed ----------
mkdirSync(CACHE_DIR, { recursive: true });
const cache = existsSync(CACHE_FILE) ? JSON.parse(readFileSync(CACHE_FILE, 'utf8')) : {};
const keyOf = (url) => url.split('?')[0];
const todo = faces.filter((f) => !cache[keyOf(f.img)]);
console.log(`${faces.length - todo.length} already done, ${todo.length} to download`);

// Keep some downloaded images in memory for the self-check afterwards.
const sampleEvery = Math.max(1, Math.floor(faces.length / 500));
const samples = [];
let done = 0;
let failed = 0;
const started = Date.now();
async function worker(queue) {
  while (queue.length) {
    const f = queue.shift();
    try {
      const buf = await fetchRetry(f.img, 'buffer');
      cache[keyOf(f.img)] = Buffer.from(await cardImageFingerprint(buf)).toString('base64');
      if (samples.length < 500 && done % sampleEvery === 0) samples.push({ face: f, buf });
    } catch (err) {
      failed++;
      if (failed < 20) console.warn(`skip ${f.name} (${f.set} ${f.number}): ${err.message}`);
    }
    done++;
    if (done % 2000 === 0) {
      console.log(`${done}/${todo.length} (${Math.round((Date.now() - started) / 1000)}s)`);
      writeFileSync(CACHE_FILE, JSON.stringify(cache)); // save progress in case the job is cut short
    }
    await sleep(25); // be gentle with Scryfall's image servers
  }
}
const queue = [...todo];
await Promise.all(Array.from({ length: 8 }, () => worker(queue)));
writeFileSync(CACHE_FILE, JSON.stringify(cache));
console.log(`Downloaded ${done - failed}, failed ${failed}`);

// ---------- 3. write the app's files ----------
const kept = faces.filter((f) => cache[keyOf(f.img)]);
const bin = new Uint8Array(kept.length * FP_BYTES);
kept.forEach((f, i) => bin.set(Buffer.from(cache[keyOf(f.img)], 'base64'), i * FP_BYTES));
mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(`${OUT_DIR}/fp.bin`, bin);
writeFileSync(`${OUT_DIR}/cards.json`, JSON.stringify(kept.map((f) => [f.name, f.set, f.number])));
writeFileSync(`${OUT_DIR}/meta.json`, JSON.stringify({ built: new Date().toISOString(), count: kept.length, source: entry.updated_at }));
console.log(`Wrote ${kept.length} fingerprints (${Math.round(bin.length / 1024)} KB)`);

// ---------- 4. self-check: does a camera-like copy of a card still find itself? ----------
// If this run downloaded few images, fetch a fresh sample so the check always has something to test.
if (samples.length < 100) {
  const step = Math.max(1, Math.floor(kept.length / 300));
  for (let i = 0; i < kept.length && samples.length < 300; i += step) {
    try { samples.push({ face: kept[i], buf: await fetchRetry(kept[i].img, 'buffer') }); } catch { /* skip */ }
  }
}

let seed = 7;
const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

// Imitate a phone photo: the card found a little off (shifted, scaled), turned slightly, re-lit, softened.
async function cameraLike(buf) {
  const big = 4;
  const W = REF_W * big;
  const H = REF_H * big;
  const pad = Math.round(W * 0.1);
  const base = await sharp(buf).resize(W, H, { fit: 'fill' })
    .rotate((rand() - 0.5) * 3, { background: { r: 40, g: 35, b: 30 } })
    .extend({ top: pad, bottom: pad, left: pad, right: pad, background: { r: 40, g: 35, b: 30 } })
    .toBuffer({ resolveWithObject: true });
  const iw = base.info.width;
  const ih = base.info.height;
  const s = 1 + (rand() - 0.5) * 0.06;
  const cw = Math.round(W * s);
  const ch = Math.round(H * s);
  const left = Math.max(0, Math.min(iw - cw, Math.round((iw - cw) / 2 + (rand() - 0.5) * W * 0.06)));
  const top = Math.max(0, Math.min(ih - ch, Math.round((ih - ch) / 2 + (rand() - 0.5) * H * 0.06)));
  const { data, info } = await sharp(base.data)
    .extract({ left, top, width: cw, height: ch })
    .modulate({ brightness: 0.75 + rand() * 0.5, saturation: 0.85 + rand() * 0.3 })
    .blur(0.8 + rand() * 1.5)
    .resize(REF_W, REF_H, { fit: 'fill' })
    .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return fingerprint(data, info.width, info.height);
}

const weights = [0, 0.05, 0.1, 0.2];
const stats = weights.map(() => ({ top1: 0, top5: 0, sameArtTop1: 0 }));
const bestDist = [];
const wrongDist = [];
for (const { face, buf } of samples) {
  const fp = await cameraLike(buf);
  weights.forEach((w, wi) => {
    const top = nearest(bin, fp, 5, w);
    const hit = top.findIndex((t) => kept[t.index] === face);
    if (hit === 0) stats[wi].top1++;
    if (hit >= 0) stats[wi].top5++;
    if (kept[top[0].index].name === face.name) stats[wi].sameArtTop1++;
    if (w === 0.1) (hit === 0 ? bestDist : wrongDist).push(Math.round(top[0].distance));
  });
}
const pct = (n) => `${Math.round((100 * n) / Math.max(1, samples.length))}%`;
const lines = weights.map((w, wi) => `colour weight ${w}: top1 ${pct(stats[wi].top1)}, top5 ${pct(stats[wi].top5)}, right name top1 ${pct(stats[wi].sameArtTop1)}`);
const median = (a) => (a.length ? a.sort((x, y) => x - y)[Math.floor(a.length / 2)] : '-');
lines.push(`distance when right: median ${median(bestDist)}; when wrong: median ${median(wrongDist)} (n=${wrongDist.length})`);
console.log(`Self-check on ${samples.length} camera-like samples:\n  ${lines.join('\n  ')}`);
// Show the result on the GitHub run page too.
console.log(`::notice title=Art matching self-check (${samples.length} samples)::${lines.join(' | ')}`);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Art matching self-check\n\n${lines.map((l) => `- ${l}`).join('\n')}\n`);
