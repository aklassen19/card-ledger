// Recognize a card by its art: compare the camera picture's fingerprint with the list built weekly from
// Scryfall's images (public/fp, made by scripts/build-fingerprints.mjs).
import { fingerprint, nearest, REF_W, REF_H } from './fingerprint.js';

let dbPromise = null;

/** Load the fingerprint list once. Resolves to null if it isn't available (the app then reads text instead). */
export function loadArtDb() {
  if (!dbPromise) {
    const base = new URL('fp/', document.baseURI).href;
    dbPromise = Promise.all([fetch(`${base}fp.bin`), fetch(`${base}cards.json`)])
      .then(async ([b, c]) => {
        if (!b.ok || !c.ok) return null;
        return { bin: new Uint8Array(await b.arrayBuffer()), cards: await c.json() };
      })
      .catch(() => null);
  }
  return dbPromise;
}

// How close a match must be, and how far ahead of the next different card, to be trusted.
// From the first self-check (50,539 artworks, camera-like copies): right matches had a median distance of 28,
// wrong ones 49. The scan log records distances so these can be adjusted with real phone scans.
const MAX_DISTANCE = 44;
const MIN_LEAD = 4;

/**
 * Match the card at `rect` in the camera picture. Returns { confident, candidates: [{ name, set, number, distance }] }
 * or null when there's no fingerprint list.
 */
export async function matchArt(video, rect) {
  const db = await loadArtDb();
  if (!db) return null;
  const c = matchArt.canvas || (matchArt.canvas = document.createElement('canvas'));
  c.width = REF_W;
  c.height = REF_H;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(video, rect.x, rect.y, rect.w, rect.h, 0, 0, REF_W, REF_H);
  const fp = fingerprint(ctx.getImageData(0, 0, REF_W, REF_H).data, REF_W, REF_H);
  const top = nearest(db.bin, fp, 8, 0.1);
  const candidates = top.map((t) => {
    const [name, set, number] = db.cards[t.index];
    return { name, set, number, distance: Math.round(t.distance * 10) / 10 };
  });
  const best = candidates[0];
  const rival = candidates.find((x) => x.name !== best.name);
  const lead = rival ? rival.distance - best.distance : 99;
  return { confident: best.distance <= MAX_DISTANCE && lead >= MIN_LEAD, lead, candidates };
}
