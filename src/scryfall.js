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

export const cardBySetNumber = (set, number) =>
  get(`/cards/${encodeURIComponent(set.toLowerCase())}/${encodeURIComponent(number)}`, { allow404: true });

export const cardByFuzzyName = (name, set) =>
  get(`/cards/named?fuzzy=${encodeURIComponent(name)}${set ? `&set=${encodeURIComponent(set.toLowerCase())}` : ''}`, { allow404: true });

export async function autocomplete(q) {
  if (q.trim().length < 2) return [];
  const r = await get(`/cards/autocomplete?q=${encodeURIComponent(q)}`);
  return r.data || [];
}

/** Every printing of a card, newest first. */
export async function printings(card) {
  const r = await get(`/cards/search?order=released&unique=prints&q=${encodeURIComponent(`oracleid:${card.oracle_id}`)}`, { allow404: true });
  return r ? r.data : [card];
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
 * Returns { card, confidence: 'exact' | 'name' } or null.
 */
export async function identify({ name, set, number }) {
  if (set && number) {
    const card = await cardBySetNumber(set, number);
    if (card && (!name || nameSimilarity(name, card.name) >= 0.6)) return { card, confidence: 'exact' };
  }
  const letters = (name || '').replace(/[^A-Za-z]/g, '');
  if (letters.length >= 3 && !/^(.)\1+$/i.test(letters)) {
    let card = set ? await cardByFuzzyName(name, set) : null;
    if (card) return { card, confidence: 'exact' };
    card = await cardByFuzzyName(name);
    if (card && nameSimilarity(name, card.name) >= 0.7) return { card, confidence: 'name' };
  }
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
