// Recognize a card by its art: compare the camera picture's fingerprint with the list built weekly from
// Scryfall's images (public/fp, made by scripts/build-fingerprints.mjs).
import { fingerprint, nearest, distance, REF_W, REF_H, FP_BYTES } from './fingerprint.js';
import { loadAi, embed, nearestAi, closestAiForName } from './embed.js';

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
// The AI recognizer's limits, on its own scale: distance = (1 − similarity) × 100.
// From AJ's scan logs (77 real scans with known answers): right matches 13 to 58, the two wrong ones 43 and 50,
// each less than 2 ahead of the next card. The log records distances so these can be adjusted.
// Also trusted: a further match that is far ahead of every other card (AJ's log: right cards at 42 to 48 with
// leads of 9 to 16, while wrong ones were never more than 2 ahead).
const AI_MAX_DISTANCE = 40;
const AI_MIN_LEAD = 3;
const AI_FAR_DISTANCE = 50;
const AI_FAR_LEAD = 8;
const AI_SURE = 36;
const FP_SURE = 38;

/** Whether an art distance is close enough for Auto mode to add the card straight away. */
let aiLimits = { max: AI_MAX_DISTANCE, lead: AI_MIN_LEAD, farMax: AI_FAR_DISTANCE, farLead: AI_FAR_LEAD, sure: AI_SURE };
export const artSure = (distance, kind) => distance != null && distance <= (kind === 'ai' ? aiLimits.sure : FP_SURE);

/** Which recognizer is in use: 'ai' if the model loaded, else 'fingerprint' (or null if neither). */
export async function recognizer() {
  if (await loadAi()) return 'ai';
  return (await loadArtDb()) ? 'fingerprint' : null;
}

async function matchAi(ai, video, rects) {
  // The art list's build says how far to trust its own model (the trained one is much surer of itself).
  if (ai.meta && ai.meta.limits) aiLimits = { ...aiLimits, ...ai.meta.limits };
  let top = null;
  let e = null;
  let used = null;
  for (const r of [].concat(rects).filter(Boolean)) {
    const v = await embed(ai, video, r);
    const near = nearestAi(ai, v, 8);
    if (!top || near[0].distance < top[0].distance) { top = near; e = v; used = { ...r, s: 1 }; }
  }
  const candidates = top.map((t) => {
    const [name, set, number] = ai.cards[t.index];
    return { name, set, number, distance: Math.round(t.distance * 10) / 10 };
  });
  const best = candidates[0];
  const rival = candidates.find((x) => x.name !== best.name);
  const lead = rival ? rival.distance - best.distance : 99;
  return { kind: 'ai', confident: (best.distance <= aiLimits.max && lead >= aiLimits.lead) || (best.distance <= aiLimits.farMax && lead >= aiLimits.farLead), lead, candidates, fp: { ai: e }, used, tries: [used] };
}

export async function matchArt(video, rects, { snapshot = false } = {}) {
  const ai = await loadAi();
  if (ai) {
    const t0 = performance.now();
    const r = await matchAi(ai, video, rects);
    r.ms = Math.round(performance.now() - t0);
    if (snapshot) Object.assign(r, snapshots(video, r.used));
    r.outline = { scale: 1 };
    delete r.used;
    delete r.tries;
    return r;
  }
  const db = await loadArtDb();
  if (!db) return null;
  const c = matchArt.canvas || (matchArt.canvas = document.createElement('canvas'));
  c.width = REF_W;
  c.height = REF_H;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  // The card's outline is never found perfectly (it may catch the inner frame, or sit a little off).
  // Try each likely outline, a bit larger and a bit smaller, and keep whichever matches best.
  const tries = [];
  for (const r of [].concat(rects).filter(Boolean)) {
    for (const s of [1, 1.05, 0.95, 1.1]) {
      const w = r.w * s;
      const h = r.h * s;
      tries.push({ x: r.x - (w - r.w) / 2, y: r.y - (h - r.h) / 2, w, h, s });
    }
  }
  let fp = null;
  let top = null;
  let used = null;
  for (const t of tries) {
    ctx.drawImage(video, t.x, t.y, t.w, t.h, 0, 0, REF_W, REF_H);
    const f = fingerprint(ctx.getImageData(0, 0, REF_W, REF_H).data, REF_W, REF_H);
    const near = nearest(db.bin, f, 8, 0.1);
    if (!top || near[0].distance < top[0].distance) { top = near; fp = f; used = t; }
  }
  const candidates = top.map((t) => {
    const [name, set, number] = db.cards[t.index];
    return { name, set, number, distance: Math.round(t.distance * 10) / 10 };
  });
  const best = candidates[0];
  const rival = candidates.find((x) => x.name !== best.name);
  const lead = rival ? rival.distance - best.distance : 99;
  const snaps = snapshot ? snapshots(video, used) : {};
  return { kind: 'fingerprint', confident: best.distance <= MAX_DISTANCE && lead >= MIN_LEAD, lead, candidates, fp, ...snaps, outline: { index: tries.indexOf(used), scale: used.s } };
}

/** Copies of the matched card for the scan log: the card itself, and a larger, slightly wider one for testing. */
function snapshots(video, used) {
  const c = document.createElement('canvas');
  c.width = REF_W;
  c.height = REF_H;
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(video, used.x, used.y, used.w, used.h, 0, 0, REF_W, REF_H);
  const w = used.w * 1.2;
  const h = used.h * 1.2;
  const big = document.createElement('canvas');
  big.width = 344;
  big.height = 480;
  const bctx = big.getContext('2d');
  bctx.imageSmoothingQuality = 'high';
  bctx.drawImage(video, used.x - (w - used.w) / 2, used.y - (h - used.h) / 2, w, h, 0, 0, big.width, big.height);
  return { picture: c.toDataURL('image/jpeg', 0.75), wide: big.toDataURL('image/jpeg', 0.8) };
}

/**
 * Once the card's name is known (from reading the title), the closest of that card's own artworks.
 * Cards often have many different artworks; this picks the one that looks like the scanned card.
 */
export async function closestArtForName(name, fp) {
  if (fp && fp.ai) {
    const ai = await loadAi();
    return ai ? closestAiForName(ai, name, fp.ai) : null;
  }
  const db = await loadArtDb();
  if (!db || !fp) return null;
  if (!db.byName) {
    db.byName = new Map();
    db.cards.forEach(([n], i) => {
      const k = n.toLowerCase();
      if (!db.byName.has(k)) db.byName.set(k, []);
      db.byName.get(k).push(i);
    });
  }
  const names = [name, ...String(name).split(' // ')].map((n) => n.toLowerCase());
  const indices = [...new Set(names.flatMap((n) => db.byName.get(n) || []))];
  let best = null;
  for (const i of indices) {
    const d = distance(db.bin, i * FP_BYTES, fp, 0, 0.1);
    if (!best || d < best.distance) best = { index: i, distance: d };
  }
  if (!best) return null;
  const [n, set, number] = db.cards[best.index];
  return { name: n, set, number, distance: Math.round(best.distance * 10) / 10, artworks: indices.length };
}
