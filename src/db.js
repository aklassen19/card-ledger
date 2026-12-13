// The collection database, stored on the phone in the browser's IndexedDB.
// Two tables:
//   "lists"   - places a card can be: the Binder (kind 'binder'), each deck (kind 'deck') and Trade / Sell (kind 'trade').
//   "entries" - one row per printing and finish in a place, with a quantity. Every entry is a card you own.
//   "scans"   - the scan log: what each scan read, what it matched, and any fix made afterwards (newest 500 kept).

const DB_NAME = 'card-ledger';
let dbPromise;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 2);
      req.onupgradeneeded = (ev) => {
        const db = req.result;
        if (ev.oldVersion < 1) {
          db.createObjectStore('lists', { keyPath: 'id', autoIncrement: true });
          const entries = db.createObjectStore('entries', { keyPath: 'id', autoIncrement: true });
          entries.createIndex('listId', 'listId');
        }
        if (ev.oldVersion < 2) db.createObjectStore('scans', { keyPath: 'id', autoIncrement: true });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function tx(store, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let result;
    Promise.resolve(fn(s)).then((r) => { result = r; });
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

const req = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });

export const getLists = () => tx('lists', 'readonly', (s) => req(s.getAll()));
export const getList = (id) => tx('lists', 'readonly', (s) => req(s.get(id)));
export const addList = (name, kind = 'deck') => tx('lists', 'readwrite', (s) => req(s.add({ name, kind, createdAt: new Date().toISOString() })));
export const renameList = async (id, name) => {
  const list = await getList(id);
  return tx('lists', 'readwrite', (s) => req(s.put({ ...list, name })));
};
/** Delete a deck. Its cards go back to the Binder unless dropCards is true. */
export async function deleteList(id, { dropCards = false } = {}) {
  const entries = await getEntries(id);
  if (dropCards) {
    await tx('entries', 'readwrite', (s) => Promise.all(entries.map((e) => req(s.delete(e.id)))));
  } else {
    const binder = (await ensureDefaults()).find((l) => l.kind === 'binder');
    for (const e of entries) await moveCopies(e.id, binder.id, e.qty);
  }
  return tx('lists', 'readwrite', (s) => req(s.delete(id)));
}

export const getEntries = (listId) => tx('entries', 'readonly', (s) => req(s.index('listId').getAll(listId)));
export const getAllEntries = () => tx('entries', 'readonly', (s) => req(s.getAll()));
export const getEntry = (id) => tx('entries', 'readonly', (s) => req(s.get(id)));
export const putEntry = (entry) => tx('entries', 'readwrite', (s) => req(s.put(entry)));
export const deleteEntry = (id) => tx('entries', 'readwrite', (s) => req(s.delete(id)));

/** Add a card to a list. If the same printing and finish is already there, bump its quantity. */
export async function addCard(listId, summary, finish, qty = 1, addedAt = new Date().toISOString()) {
  const existing = (await getEntries(listId)).find((e) => e.scryfallId === summary.scryfallId && e.finish === finish);
  if (existing) {
    existing.qty += qty;
    Object.assign(existing, { prices: summary.prices, pricesUpdatedAt: summary.pricesUpdatedAt });
    await putEntry(existing);
    return existing;
  }
  const entry = { ...summary, listId, finish, qty, addedAt };
  entry.id = await tx('entries', 'readwrite', (s) => req(s.add(entry)));
  return entry;
}

/** Mark or unmark a card as a deck's commander (two allowed, for partners). */
export async function setCommander(listId, entryId, on) {
  const list = await getList(listId);
  let ids = (list.commanders || []).filter((x) => x !== entryId);
  if (on) ids = [...ids, entryId].slice(-2);
  return tx('lists', 'readwrite', (s) => req(s.put({ ...list, commanders: ids })));
}

/** Move some copies of a saved card to another place (deck, Binder, Trade / Sell). Returns the moved entry. */
export async function moveCopies(entryId, toListId, qty) {
  const e = await getEntry(entryId);
  if (!e || e.listId === toListId) return e;
  const n = Math.min(qty, e.qty);
  const { id, listId, qty: _q, ...card } = e;
  if (n >= e.qty) {
    await deleteEntry(e.id);
    const from = await getList(e.listId);
    if (from && (from.commanders || []).includes(e.id)) await setCommander(from.id, e.id, false);
  }
  else await putEntry({ ...e, qty: e.qty - n });
  return addCard(toListId, card, e.finish, n, e.addedAt);
}

/** Swap the card on a saved entry for a different one (used by "Wrong card? Fix it"). Keeps place, quantity and history. */
export async function replaceCard(entryId, summary) {
  const e = await getEntry(entryId);
  const finish = summary.finishes.includes(e.finish) ? e.finish : summary.finishes[0];
  const next = { ...e, ...summary, finish };
  await putEntry(next);
  return next;
}

// ---------- scan log ----------
const SCAN_LOG_LIMIT = 500;

export async function addScan(record) {
  const id = await tx('scans', 'readwrite', (s) => req(s.add(record)));
  if (id % 25 === 0) {
    // Now and then, drop the oldest scans beyond the limit.
    const keys = await tx('scans', 'readonly', (s) => req(s.getAllKeys()));
    const extra = keys.length - SCAN_LOG_LIMIT;
    if (extra > 0) await tx('scans', 'readwrite', (s) => Promise.all(keys.slice(0, extra).map((k) => req(s.delete(k)))));
  }
  return id;
}

export async function updateScan(id, patch) {
  const rec = await tx('scans', 'readonly', (s) => req(s.get(id)));
  if (rec) await tx('scans', 'readwrite', (s) => req(s.put({ ...rec, ...patch })));
}

export const getScans = () => tx('scans', 'readonly', (s) => req(s.getAll()));
export const countScans = () => tx('scans', 'readonly', (s) => req(s.count()));
export const clearScans = () => tx('scans', 'readwrite', (s) => req(s.clear()));

/** Make sure the Binder and Trade / Sell exist; returns all places, Binder first, then decks, then Trade / Sell. */
export async function ensureDefaults() {
  let lists = await getLists();
  let changed = false;
  if (!lists.some((l) => l.kind === 'binder')) { await addList('Binder', 'binder'); changed = true; }
  if (!lists.some((l) => l.kind === 'trade')) { await addList('Trade / Sell', 'trade'); changed = true; }
  if (changed) lists = await getLists();
  const order = { binder: 0, deck: 1, trade: 2 };
  return lists
    .map((l) => ({ ...l, kind: l.kind || 'deck' }))
    .sort((a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name));
}
