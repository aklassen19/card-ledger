// Talks to Scryfall (https://scryfall.com/docs/api), the free Magic card database.
import { nameSimilarity } from './parse.js';

const API = 'https://api.scryfall.com';
const MIN_GAP_MS = 110; // Scryfall asks for no more than ~10 requests a second.
let last = 0;
let chain = Promise.resolve();

function throttle() {
  chain = chain.then(async () => {
    const wait = last + MIN_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    last = Date.now();
  });
  return chain;
}

async function get(path, { allow404 = false } = {}) {
  await throttle();
  const res = await fetch(API + path, { headers: { Accept: 'application/json' } });
  if (res.status === 404 && allow404) return null;
  if (!res.ok) throw new Error(`Scryfall answered ${res.status}`);
  return res.json();
}

async function post(path, body) {
  await throttle();
  const res = await fetch(API + path, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Scryfall answered ${res.status}`);
  return res.json();
}

// Remembered for a while, so the early lookup made while the title is still being read gets reused.
const setNumberCache = new Map();
export function cardBySetNumber(set, number) {
  const key = `${set.toLowerCase()}/${number}`;
  if (!setNumberCache.has(key)) {
    const p = get(`/cards/${encodeURIComponent(set.toLowerCase())}/${encodeURIComponent(number)}`, { allow404: true });
    setNumberCache.set(key, p);
    p.catch(() => setNumberCache.delete(key));
    setTimeout(() => setNumberCache.delete(key), 10 * 60 * 1000);
    if (setNumberCache.size > 300) setNumberCache.delete(setNumberCache.keys().next().value);
  }
  return setNumberCache.get(key);
}

export const cardById = (id) => get(`/cards/${encodeURIComponent(id)}`, { allow404: true });

export const cardByExactName = (name) => get(`/cards/named?exact=${encodeURIComponent(name)}`, { allow404: true });

export const cardByFuzzyName = (name, set) =>
  get(`/cards/named?fuzzy=${encodeURIComponent(name)}${set ? `&set=${encodeURIComponent(set.toLowerCase())}` : ''}`, { allow404: true });

export async function autocomplete(q) {
  if (q.trim().length < 2) return [];
  const r = await get(`/cards/autocomplete?q=${encodeURIComponent(q)}`);
  return r.data || [];
}

// ---------- real set codes, to correct misread ones ----------
let setCodes = null;

/** Scryfall's list of set codes, fetched once a week and kept on the phone. */
export async function loadSetCodes() {
  if (setCodes) return setCodes;
  try {
    const saved = JSON.parse(localStorage.getItem('setCodes') || 'null');
    if (saved && Date.now() - saved.at < 7 * 864e5) return (setCodes = new Set(saved.codes));
  } catch { /* fetch below */ }
  const r = await get('/sets');
  const codes = r.data.map((s) => s.code.toUpperCase());
  localStorage.setItem('setCodes', JSON.stringify({ at: Date.now(), codes }));
  return (setCodes = new Set(codes));
}

// Characters the reader tends to mix up.
const LOOKALIKE = { 0: 'O', O: '0', 1: 'I', I: '1', 5: 'S', S: '5', 8: 'B', B: '8', 2: 'Z', Z: '2', 6: 'G', G: '6' };

/**
 * Turn a read set code into a real one: unchanged if it exists, otherwise the single real code that is one
 * character off (preferring look-alike characters). Returns null if there's no clear answer.
 */
export async function correctSetCode(code) {
  if (!code) return null;
  const codes = await loadSetCodes().catch(() => null);
  if (!codes) return code;
  if (codes.has(code)) return code;
  const near = [];
  for (const c of codes) {
    if (c.length !== code.length) continue;
    let diff = 0;
    let lookalike = true;
    for (let i = 0; i < c.length && diff < 2; i++) {
      if (c[i] !== code[i]) { diff++; if (LOOKALIKE[code[i]] !== c[i]) lookalike = false; }
    }
    if (diff === 1) near.push({ c, lookalike });
  }
  const alike = near.filter((n) => n.lookalike);
  if (alike.length === 1) return alike[0].c;
  if (near.length === 1) return near[0].c;
  return null;
}

/** Among a card's printings, the one that best fits a partly read set code and collector number, or null. */
async function closestPrinting(card, set, number) {
  const all = await printings(card);
  const score = (c) => {
    let sc = 0;
    if (number && c.collector_number.replace(/^0+/, '') === number) sc += 2;
    if (set) {
      const a = set.toUpperCase();
      const b = c.set.toUpperCase();
      const same = [...a].filter((ch, i) => b[i] === ch).length;
      if (a === b) sc += 3;
      else if (a.length === b.length && same >= a.length - 1) sc += 1.5; // one character misread
    }
    return sc;
  };
  let best = null;
  let bestScore = 0;
  for (const c of all) {
    const sc = score(c);
    if (sc > bestScore) { best = c; bestScore = sc; }
  }
  return bestScore >= 2 ? best : null;
}

/** Every printing of a card, newest first (remembered for the session). */
const printingsCache = new Map();
export function printings(card) {
  const key = card.oracle_id || (card.card_faces && card.card_faces[0].oracle_id);
  if (!printingsCache.has(key)) {
    const p = get(`/cards/search?order=released&unique=prints&q=${encodeURIComponent(`oracleid:${key}`)}`, { allow404: true })
      .then((r) => (r && Array.isArray(r.data) ? r.data : [card]));
    printingsCache.set(key, p);
    p.catch(() => printingsCache.delete(key));
  }
  return printingsCache.get(key);
}

/** The art of a card (both faces for double-faced cards), to tell which printings share the same picture. */
export const artOf = (card) => card.illustration_id || (card.card_faces || []).map((f) => f.illustration_id).join('|');

/**
 * Of the printings that share this card's art, the one that fits a read set code and number.
 * Returns { card, options } where options are all same-art printings and card is null if it can't tell.
 */
export async function pickSameArtPrinting(base, set, number) {
  const art = artOf(base);
  const all = await printings(base).catch(() => [base]);
  let options = all.filter((c) => artOf(c) === art);
  if (!options.length) options = [base];
  if (options.length === 1) return { card: options[0], options };
  const num = (c) => c.collector_number.replace(/^0+/, '');
  const pick =
    (set && number && options.find((c) => c.set.toUpperCase() === set && num(c) === number)) ||
    (set && options.filter((c) => c.set.toUpperCase() === set).length === 1 && options.find((c) => c.set.toUpperCase() === set)) ||
    (number && options.filter((c) => num(c) === number).length === 1 && options.find((c) => num(c) === number)) ||
    null;
  return { card: pick, options: rankForGuess(options) };
}

// When the printing can't be told apart, guess the one most people own: a regular release, not a promo,
// collector's edition or reprint box, and among those the cheapest (the most copies exist). Best guess first.
const SPECIAL_SETS = new Set(['30A', 'PLST', 'SLD', 'LEA', 'LEB', 'CED', 'CEI', 'PTC', 'SUM']);
function rankForGuess(options) {
  const special = (c) => c.promo || c.digital || SPECIAL_SETS.has(c.set.toUpperCase()) || ['memorabilia', 'promo', 'funny', 'box'].includes(c.set_type);
  const price = (c) => Number((c.prices && (c.prices.usd || c.prices.usd_foil)) || 1e6);
  return [...options].sort((a, b) => special(a) - special(b) || price(a) - price(b));
}

/** Fresh data for many cards at once (75 per request). Returns a map of id -> card. */
export async function refreshCards(ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 75) {
    const chunk = ids.slice(i, i + 75).map((id) => ({ id }));
    const r = await post('/cards/collection', { identifiers: chunk });
    for (const c of r.data) out.set(c.id, c);
  }
  return out;
}

/**
 * Work out which card a scan shows.
 * Tries the exact printing from the set code and number first, then the name.
 * Returns { card, confidence: 'exact' | 'name' | 'number' } or null.
 */
export async function identify({ name, set, number }) {
  // A card found by set code and number whose name doesn't match what we read. Kept as a fallback, because
  // special frames (Masterpieces, showcase, borderless) often defeat the name reading while the small print reads fine.
  let byNumber = null;
  if (set && number) {
    const card = await cardBySetNumber(set, number);
    if (card && (!name || nameSimilarity(name, card.name) >= 0.6)) return { card, confidence: 'exact' };
    byNumber = card;
  }
  const letters = (name || '').replace(/[^A-Za-z]/g, '');
  if (letters.length >= 3 && !/^(.)\1+$/i.test(letters)) {
    let card = set ? await cardByFuzzyName(name, set) : null;
    if (card) return { card, confidence: 'exact' };
    card = await cardByFuzzyName(name);
    if (card && nameSimilarity(name, card.name) >= 0.7) {
      // The name is right but the set code didn't read cleanly. Use whatever we did read (number, set code)
      // to pick the right printing instead of Scryfall's default one.
      if (set || number) {
        const better = await closestPrinting(card, set, number).catch(() => null);
        if (better) return { card: better, confidence: 'exact' };
      }
      return { card, confidence: 'name' };
    }
  }
  if (byNumber) return { card: byNumber, confidence: 'number' };
  return null;
}

/** The pieces of a Scryfall card that the app keeps. */
export function summarize(card) {
  const face = card.image_uris ? card : (card.card_faces && card.card_faces[0]) || {};
  const img = face.image_uris || {};
  return {
    scryfallId: card.id,
    name: card.name,
    set: card.set.toUpperCase(),
    setName: card.set_name,
    collectorNumber: card.collector_number,
    rarity: card.rarity,
    typeLine: face.type_line || card.type_line || '',
    colorIdentity: card.color_identity || [],
    manaValue: card.cmc ?? 0,
    finishes: card.finishes || ['nonfoil'],
    imageSmall: img.small || '',
    imageNormal: img.normal || img.large || '',
    scryfallUri: card.scryfall_uri,
    tcgplayerUri: (card.purchase_uris && card.purchase_uris.tcgplayer) || '',
    prices: card.prices || {},
    pricesUpdatedAt: new Date().toISOString(),
  };
}

const FINISH_PRICE = { nonfoil: 'usd', foil: 'usd_foil', etched: 'usd_etched' };
const FINISH_PRICE_EUR = { nonfoil: 'eur', foil: 'eur_foil', etched: 'eur' };

/** The US dollar price for one copy in the given finish, or null if Scryfall has none. */
export function priceUsd(prices, finish) {
  const v = prices && prices[FINISH_PRICE[finish] || 'usd'];
  return v ? Number(v) : null;
}

export function priceEur(prices, finish) {
  const v = prices && prices[FINISH_PRICE_EUR[finish] || 'eur'];
  return v ? Number(v) : null;
}
