import './style.css';
import * as db from './db.js';
import * as sf from './scryfall.js';
import * as ocr from './ocr.js';
import { cleanName, parseCollectorInfo } from './parse.js';
import { toCsv, toXlsxBlob, deliver } from './export.js';
import { recognizer, matchArt, closestArtForName, artSure } from './artmatch.js';

const view = document.getElementById('view');
const sheetRoot = document.getElementById('sheet');
const toastEl = document.getElementById('toast');

// ---------- small helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => (n == null ? '—' : `$${n.toFixed(2)}`);
const euro = (n) => (n == null ? '—' : `€${n.toFixed(2)}`);
const FINISH_LABEL = { nonfoil: 'Regular', foil: 'Foil', etched: 'Etched' };

function toast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => toastEl.classList.remove('show'), 2200);
}

function entryValue(e) {
  const p = sf.priceUsd(e.prices, e.finish);
  return p == null ? 0 : p * e.qty;
}

let audioCtx;
function beep() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.frequency.value = 1320;
    g.gain.setValueAtTime(0.25, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.15);
    o.connect(g).connect(audioCtx.destination);
    o.start();
    o.stop(audioCtx.currentTime + 0.16);
  } catch { /* sound is optional */ }
  if (navigator.vibrate) navigator.vibrate(60);
}

// Snapshots in the scan log are on unless turned off: they are what makes a misread card diagnosable.
const snapshotsOn = () => localStorage.getItem('scanSnapshots') !== '0';
const cardRef = (c) => ({ scryfallId: c.id || c.scryfallId, name: c.name, set: String(c.set).toUpperCase(), number: c.collector_number || c.collectorNumber });

function currentListId() {
  return Number(localStorage.getItem('currentList')) || null;
}
function setCurrentList(id) {
  localStorage.setItem('currentList', String(id));
}

const placeLabel = (l) => (l.kind === 'deck' ? `Deck: ${l.name}` : l.name);

async function listOptions(selectedId, { exclude } = {}) {
  const lists = (await db.ensureDefaults()).filter((l) => l.id !== exclude);
  const sel = lists.find((l) => l.id === selectedId) ? selectedId : lists[0].id;
  return {
    lists,
    selected: sel,
    html: lists.map((l) => `<option value="${l.id}" ${l.id === sel ? 'selected' : ''}>${esc(placeLabel(l))}</option>`).join(''),
  };
}

// ---------- router ----------
let leaveView = null;

async function route() {
  if (leaveView) { leaveView(); leaveView = null; }
  closeSheet();
  const [hash, query] = (location.hash || '#/scan').split('?');
  const [, page, id] = hash.split('/');
  const params = new URLSearchParams(query || '');
  document.querySelectorAll('nav a').forEach((a) => a.classList.toggle('active', a.dataset.tab === (page === 'list' || page === 'entry' ? 'lists' : page)));
  try {
    if (page === 'lists') await renderLists();
    else if (page === 'list') await renderList(Number(id));
    else if (page === 'entry') await renderEntry(Number(id));
    else if (page === 'search') await renderSearch(params);
    else await renderScan();
  } catch (err) {
    console.error(err);
    view.innerHTML = `<div class="pad"><p class="error">Something went wrong: ${esc(err.message)}</p></div>`;
  }
}
window.addEventListener('hashchange', route);

// ---------- scan screen ----------
async function renderScan() {
  const { selected, html } = await listOptions(currentListId());
  setCurrentList(selected);
  view.innerHTML = `
    <section class="scan">
      <div class="camera">
        <video id="video" playsinline muted autoplay></video>
        <div class="guide" id="guide"></div>
        <div class="flash" id="flash"></div>
        <div class="status" id="status">Starting camera…</div>
      </div>
      <div class="scan-bar">
        <label class="list-pick">Saving to
          <select id="scanList">${html}</select>
        </label>
        <div class="scan-buttons">
          <button id="autoBtn" class="btn ghost">Auto: off</button>
          <button id="scanBtn" class="btn primary big">Scan</button>
        </div>
        <div id="recent" class="recent"></div>
      </div>
    </section>`;

  const video = document.getElementById('video');
  const guide = document.getElementById('guide');
  const status = document.getElementById('status');
  const flash = document.getElementById('flash');
  const scanBtn = document.getElementById('scanBtn');
  const autoBtn = document.getElementById('autoBtn');
  const recent = document.getElementById('recent');
  document.getElementById('scanList').onchange = (e) => setCurrentList(Number(e.target.value));

  let stream;
  let alive = true;
  let busy = false;
  let auto = false;
  let timer = null;

  // iPhones stop the camera when the screen locks or the app goes to the background.
  // Turn it off ourselves when hidden, and start the scan screen fresh when the app comes back.
  const stopCamera = () => { if (stream) stream.getTracks().forEach((t) => t.stop()); };
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') { clearInterval(timer); stopCamera(); }
    else if (alive) route();
  };
  const onPageShow = (ev) => { if (ev.persisted && alive) route(); };
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pageshow', onPageShow);

  leaveView = () => {
    alive = false;
    clearInterval(timer);
    stopCamera();
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pageshow', onPageShow);
  };

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: false,
    });
    if (!alive) { stream.getTracks().forEach((t) => t.stop()); return; }
    video.srcObject = stream;
    // If the phone cuts the camera off (a call, Control Center, another app using it), start it again.
    stream.getVideoTracks().forEach((t) => t.addEventListener('ended', () => {
      if (alive && document.visibilityState === 'visible') route();
    }));
    await video.play();
    status.textContent = 'Hold the card inside the frame. It doesn’t need to line up exactly.';
  } catch (err) {
    status.textContent = 'Camera not available. Allow camera access, or use Search.';
    status.classList.add('error');
    return;
  }
  ocr.warmUp().catch(() => {});
  sf.loadSetCodes().catch(() => {});
  status.textContent += ' Loading the card recognizer…';
  recognizer().then((kind) => {
    if (!alive || status.classList.contains('added') || !/Loading the card recognizer/.test(status.textContent)) return;
    status.textContent = `Hold the card inside the frame. It doesn’t need to line up exactly. (${kind === 'ai' ? 'AI matcher ready' : kind ? 'Basic matcher' : 'Reading text only'})`;
  });

  async function scanOnce() {
    if (busy || !video.videoWidth) return null;
    busy = true;
    scanBtn.disabled = true;
    if (!auto) status.textContent = 'Reading card…';
    const t0 = performance.now();
    const log = { at: new Date().toISOString(), mode: auto ? 'auto' : 'tap', video: `${video.videoWidth}x${video.videoHeight}` };
    try {
      // Read the small print first. If its set code and number find a card, that's the exact printing and the
      // title doesn't need reading at all. Only read the title when the small print isn't enough.
      const readCrops = async (crops) => {
        const bottomText = await ocr.readBottomText(crops.bottom);
        const info = parseCollectorInfo(bottomText);
        const readSet = info.set;
        if (info.set) info.set = await sf.correctSetCode(info.set);
        if (info.set && info.number && info.numberSure) {
          const card = await sf.cardBySetNumber(info.set, info.number).catch(() => null);
          if (card) return { crops, bottomText, readSet, nameText: '', name: '', ...info, direct: card };
        }
        const nameText = await ocr.readNameLine(crops.name);
        return { crops, bottomText, readSet, nameText, name: cleanName(nameText), ...info };
      };
      const shot = await ocr.captureSharpest(video, guide);
      log.located = shot.located;
      log.sharpness = shot.sharpness;
      if (snapshotsOn()) log.snapshots = { name: ocr.snapshot(shot.name), bottom: ocr.snapshot(shot.bottom) };

      // 1. Recognize the art. The small print is then only needed to choose between printings with the same art.
      let found = null;
      const art = await matchArt(video, [shot.card, shot.located === 'edges' ? ocr.guideInVideo(video, guide) : null], { snapshot: snapshotsOn() }).catch(() => null);
      if (art) log.art = { kind: art.kind, ms: art.ms, confident: art.confident, lead: art.lead, top: art.candidates.slice(0, 3), outline: art.outline };
      if (art && art.picture && log.snapshots) { log.snapshots.card = art.picture; log.snapshots.wide = art.wide; }
      if (art && art.confident) {
        const b = art.candidates[0];
        const base = await sf.cardBySetNumber(b.set, b.number).catch(() => null);
        if (base) {
          let pick = await sf.pickSameArtPrinting(base, null, null);
          if (pick.options.length > 1) {
            const bottomText = await ocr.readBottomText(shot.bottom);
            const info = parseCollectorInfo(bottomText);
            const readSet = info.set;
            if (info.set) info.set = await sf.correctSetCode(info.set);
            Object.assign(log, { bottomText, parsed: { ...info, readSet } });
            pick = await sf.pickSameArtPrinting(base, info.set, info.number);
          }
          found = pick.card
            ? { card: pick.card, confidence: pick.options.length > 1 ? 'art+print' : 'art' }
            : { card: pick.options[0], confidence: 'art-guess', options: pick.options };
        }
      }

      // 2. Otherwise read the text: small print first, the title only if needed.
      if (!found) {
        let r = await readCrops(shot);
        // If the card outline it found gave nothing readable, try the on-screen frame instead.
        if (!r.direct && !r.name && !r.set && !r.number && r.crops.located === 'edges') {
          r = await readCrops({ located: 'frame', ...ocr.regionsFromRect(video, ocr.guideInVideo(video, guide)) });
        }
        const { nameText, bottomText, name, set, number } = r;
        Object.assign(log, { nameText, bottomText, parsed: { name, set, number, numberSure: r.numberSure, readSet: r.readSet } });
        found = r.direct ? { card: r.direct, confidence: 'direct' } : await sf.identify({ name, set, number });
        if (!found) log.failName = name;
        // The name is known, but which version? Unless the small print named the exact printing, compare the
        // scanned art with every artwork of this card and take the closest, then pick among its printings.
        const exactPrint = found && found.card.set.toUpperCase() === set && found.card.collector_number.replace(/^0+/, '') === number;
        if (found && !exactPrint && art) {
          const near = await closestArtForName(found.card.name, art.fp);
          if (near) {
            log.artForName = near;
            const base = await sf.cardBySetNumber(near.set, near.number).catch(() => null);
            if (base) {
              const pick = await sf.pickSameArtPrinting(base, set, number);
              found = pick.card
                ? { card: pick.card, confidence: 'name+art' }
                : { card: pick.options[0], confidence: 'art-guess', options: pick.options };
            }
          }
        }
      }
      log.readMs = Math.round(performance.now() - t0);
      // How well the scanned art agrees with the card found (closest of that card's artworks). Low = agrees.
      if (found && art) {
        const near = await closestArtForName(found.card.name, art.fp).catch(() => null);
        if (near) { found.artDistance = log.artDistance = near.distance; found.artSure = artSure(near.distance, art.kind); }
      }
      // Sure enough for Auto to add at once: the art clearly agrees; or a confident art match found this card;
      // or the small print gave the set and number exactly as printed (number with its "/total", set code read
      // without needing correction).
      if (found) {
        const p = log.parsed || {};
        const artFound = art && art.confident && found.confidence && found.confidence.startsWith('art');
        const exactPrint = found.confidence === 'direct' && p.readSet && p.readSet === p.set; // direct needs a sure number
        found.sure = log.sure = !!(found.artSure || artFound || exactPrint);
      }
      log.totalMs = Math.round(performance.now() - t0);
      log.match = found ? { ...cardRef(found.card), how: { 'name+art': 'name read, then closest of its artworks', art: 'art (only printing with this art)', 'art+print': 'art, then small print for the printing', 'art-guess': 'art; printing guessed', direct: 'set and number (title not needed)', exact: 'name with set and number', name: 'name only', number: 'set and number only' }[found.confidence] } : null;
      const logId = await db.addScan(log).catch(() => null);
      if (!found) {
        if (auto) return null; // keep showing the last card added; Auto quietly tries again
        const name = log.failName;
        status.innerHTML = `${esc(name ? `Couldn't match “${name}”.` : 'Couldn’t read the card. Hold it flat and fill the frame.')} <a href="#/search${logId ? `?log=${logId}` : ''}">Search instead</a>`;
        return null;
      }
      if (!auto) status.textContent = `${found.card.name} · ${found.card.set.toUpperCase()} #${found.card.collector_number}`;
      return { ...found, logId };
    } catch (err) {
      status.textContent = navigator.onLine ? `Problem: ${err.message}` : 'No internet connection.';
      db.addScan({ ...log, error: String(err.message || err) }).catch(() => {});
      return null;
    } finally {
      busy = false;
      scanBtn.disabled = false;
    }
  }

  scanBtn.onclick = async () => {
    const found = await scanOnce();
    if (found && alive) openCardSheet(found.card, { listId: currentListId(), logId: found.logId, options: found.options, note: found.options ? `This art was printed ${found.options.length} times. Tap yours below.` : found.confidence === 'name' ? 'Matched by name only. Check the set below.' : found.confidence === 'number' ? 'Matched by the set code and number (the name was hard to read). Check it’s right.' : '' });
  };

  // Auto mode: wait for a new card to be set down and held still, read it, add it, beep, repeat.
  // The strip under the buttons has a fixed height, so the camera frame never moves while scanning.
  let addedCount = 0;
  function showRecent(entry, finish) {
    addedCount++;
    recent.innerHTML = `<a href="#/entry/${entry.id}" class="recent-item"><img src="${esc(entry.imageSmall)}" alt=""><span>${esc(entry.name)}<small>${esc(entry.set)} #${esc(entry.collectorNumber)} · ${money(sf.priceUsd(entry.prices, finish))}</small></span><b>${addedCount} added</b></a>`;
  }

  autoBtn.onclick = () => {
    auto = !auto;
    autoBtn.textContent = auto ? 'Auto: on' : 'Auto: off';
    autoBtn.classList.toggle('on', auto);
    scanBtn.hidden = auto;
    if (auto) beep(); // also unlocks sound on iPhone, which needs a tap first
    clearInterval(timer);
    status.classList.remove('added');
    if (!auto) { status.textContent = 'Hold the card inside the frame. It doesn’t need to line up exactly.'; return; }
    status.textContent = 'Auto: put a card in the frame';
    let prev = null;
    let armed = true; // ready to read; set again whenever something moves in the frame (a card taken away or put down)
    let lastAddedId = null;
    let tries = 0;
    let pending = null; // a match seen once that still needs a second read to agree
    let lastAdd = null; // { entry, at, sure }: the last card added, in case a better read follows at once
    timer = setInterval(async () => {
      if (busy || !video.videoWidth) return;
      const sig = ocr.signature(video, guide);
      const motion = ocr.difference(sig, prev);
      prev = sig;
      // Small shakes of a hand-held phone don't count as moving.
      if (motion > 16) { armed = true; tries = 0; return; }
      if (!armed) return;
      const found = await scanOnce();
      if (!auto) return;
      if (!found) { if (++tries >= 8) armed = false; return; } // e.g. the empty table between cards
      tries = 0;
      // Add straight away only when the art clearly agrees with the card found. Otherwise read again,
      // and add only once two reads in a row agree on the card.
      // Not sure: wait until another read (within a few seconds, failed reads in between are fine) agrees.
      const sure = !!found.sure;
      const key = found.card.oracle_id || found.card.name;
      if (!sure && (!pending || pending.key !== key || Date.now() - pending.at > 8000)) {
        pending = { key, at: Date.now() };
        if (found.logId) db.updateScan(found.logId, { held: 'waiting for a second read to agree' });
        return; // stays armed, so the next still frame reads again
      }
      pending = null;
      armed = false;
      // A guess just added, and now a different, surer card for what is still the same card in the frame
      // (the picture looks the same as when the guess was added): take the guess back out.
      const sameView = lastAdd && ocr.difference(sig, lastAdd.sig) < 20;
      if (lastAdd && !lastAdd.sure && sure && sameView && Date.now() - lastAdd.at < 5000 && lastAdd.entry.scryfallId !== found.card.id) {
        const prevEntry = await db.getEntry(lastAdd.entry.id);
        if (prevEntry) {
          if (prevEntry.qty > 1) await db.putEntry({ ...prevEntry, qty: prevEntry.qty - 1 });
          else await db.deleteEntry(prevEntry.id);
          if (prevEntry.scanLogId) db.updateScan(prevEntry.scanLogId, { replacedBy: cardRef(found.card) });
          addedCount = Math.max(0, addedCount - 1);
        }
        lastAddedId = null;
      }
      // Never add the same printing twice in a row. A second copy can be added with + on the card.
      if (found.card.id === lastAddedId) {
        status.innerHTML = `<span class="pill same">Already added: ${esc(found.card.name)} · ${esc(found.card.set.toUpperCase())} #${esc(found.card.collector_number)}</span>`;
        status.classList.add('added');
        if (found.logId) db.updateScan(found.logId, { skippedDuplicate: true });
        return;
      }
      lastAddedId = found.card.id;
      const summary = sf.summarize(found.card);
      const finish = summary.finishes.includes('nonfoil') ? 'nonfoil' : summary.finishes[0];
      const entry = await db.addCard(currentListId(), summary, finish, 1);
      lastAdd = { entry, at: Date.now(), sure, sig };
      if (found.logId) { entry.scanLogId = found.logId; await db.putEntry(entry); db.updateScan(found.logId, { added: true }); }
      beep();
      flash.classList.remove('go');
      void flash.offsetWidth;
      flash.classList.add('go');
      if (found.options) {
        status.innerHTML = `<button class="pill guess">${summary.imageSmall ? `<img src="${esc(summary.imageSmall)}" alt="">` : ''}<b>✓ ${esc(found.card.name)}</b> ${esc(found.card.set.toUpperCase())}? Set guessed. Tap to pick yours</button>`;
        const card = found.card;
        const options = found.options;
        status.querySelector('button').onclick = () => openCardSheet(card, { fixEntryId: entry.id, options, note: `This art was printed ${options.length} times. Tap yours.` });
      } else {
        status.innerHTML = `<button class="pill">${summary.imageSmall ? `<img src="${esc(summary.imageSmall)}" alt="">` : ''}<b>✓ ${esc(found.card.name)}</b> ${esc(found.card.set.toUpperCase())} #${esc(found.card.collector_number)} · ${money(sf.priceUsd(summary.prices, finish))} <u>Change set</u></button>`;
        const card = found.card;
        status.querySelector('button').onclick = () => openCardSheet(card, { fixEntryId: entry.id, openPrints: true, note: 'Is this the right set? Tap yours below.' });
      }
      status.classList.add('added');
      showRecent(entry, finish);
    }, 150);
  };
}

// ---------- card sheet (after a scan or a search) ----------
function closeSheet() {
  sheetRoot.innerHTML = '';
  sheetRoot.classList.remove('open');
}

// logId: the scan that found this card (to note whether it was right). fromSearch: the scan failed and the user searched.
// fixEntryId: the user is replacing a wrongly scanned saved card.
// openPrints: show the card's printings straight away (for changing the set of a saved card).
async function openCardSheet(card, { listId, note = '', logId = null, fromSearch = false, fixEntryId = null, options = null, openPrints = false } = {}) {
  const originalId = card.id;
  let summary = sf.summarize(card);
  let finish = summary.finishes.includes('nonfoil') ? 'nonfoil' : summary.finishes[0];
  let qty = 1;
  const lists = await listOptions(listId || currentListId());

  function draw() {
    sheetRoot.classList.add('open');
    sheetRoot.innerHTML = `
      <div class="sheet-backdrop" data-close></div>
      <div class="sheet-panel">
        <button class="sheet-x" data-close aria-label="Close">✕</button>
        ${note ? `<p class="note">${esc(note)}</p>` : ''}
        <div class="card-row">
          <img class="card-img" src="${esc(summary.imageNormal)}" alt="${esc(summary.name)}">
          <div class="card-facts">
            <h2>${esc(summary.name)}</h2>
            <p>${esc(summary.setName)}<br><span class="muted">${esc(summary.set)} #${esc(summary.collectorNumber)} · ${esc(summary.rarity)}</span></p>
            ${priceTable(summary.prices)}
            <button class="btn ghost small" id="prints">Other printings</button>
          </div>
        </div>
        <div class="choose">
          <div class="seg">${summary.finishes.map((f) => `<button data-finish="${f}" class="${f === finish ? 'on' : ''}">${FINISH_LABEL[f] || f}</button>`).join('')}</div>
          <div class="qty"><button data-q="-1">−</button><span>${qty}</span><button data-q="1">+</button></div>
        </div>
        ${fixEntryId ? `<button class="btn primary big wide" id="fixBtn">${openPrints || options ? `Use ${esc(summary.set)} #${esc(summary.collectorNumber)}` : 'Replace with this card'}</button>` : `
        <label class="list-pick">Add to <select id="sheetList">${lists.html}</select></label>
        <button class="btn primary big wide" id="addBtn">Add · ${money(sf.priceUsd(summary.prices, finish))} each</button>
        ${logId && !fromSearch ? `<a class="wrong" href="#/search?log=${logId}">Wrong card? Search for the right one</a>` : ''}`}
        <div id="printGrid"></div>
      </div>`;
    sheetRoot.querySelectorAll('[data-close]').forEach((el) => (el.onclick = closeSheet));
    sheetRoot.querySelectorAll('[data-finish]').forEach((el) => (el.onclick = () => { finish = el.dataset.finish; draw(); }));
    sheetRoot.querySelectorAll('[data-q]').forEach((el) => (el.onclick = () => { qty = Math.max(1, qty + Number(el.dataset.q)); draw(); }));
    const fixBtn = document.getElementById('fixBtn');
    if (fixBtn) fixBtn.onclick = async () => {
      const before = await db.getEntry(fixEntryId);
      const after = await db.replaceCard(fixEntryId, summary);
      const sameCard = before.name === after.name;
      if (before.scanLogId) db.updateScan(before.scanLogId, { correction: { ...cardRef(summary), via: sameCard ? 'changed set' : 'fixed saved card' } });
      closeSheet();
      toast(sameCard ? `Changed to ${after.set} #${after.collectorNumber}` : `Fixed: now ${after.name}`);
      // While scanning, stay on the camera; elsewhere, show the updated card.
      if ((location.hash || '#/scan').startsWith('#/scan')) {
        const pill = document.querySelector('#status .pill');
        if (pill) pill.innerHTML = `<b>✓ ${esc(after.name)}</b> ${esc(after.set)} #${esc(after.collectorNumber)} · ${money(sf.priceUsd(after.prices, after.finish))} (changed)`;
      } else if (location.hash === `#/entry/${fixEntryId}`) route();
      else location.hash = `#/entry/${fixEntryId}`;
    };
    const addBtn = document.getElementById('addBtn');
    if (addBtn) addBtn.onclick = async () => {
      const id = Number(document.getElementById('sheetList').value);
      setCurrentList(id);
      const entry = await db.addCard(id, summary, finish, qty);
      if (logId) {
        entry.scanLogId = logId;
        await db.putEntry(entry);
        if (fromSearch) db.updateScan(logId, { added: true, correction: { ...cardRef(summary), via: 'search' } });
        else if (summary.scryfallId !== originalId) db.updateScan(logId, { added: true, correction: { ...cardRef(summary), via: 'other printing' } });
        else db.updateScan(logId, { added: true });
      }
      closeSheet();
      toast(`Added ${qty} × ${summary.name}`);
    };
    const showPrints = async (list) => {
      const grid = document.getElementById('printGrid');
      grid.innerHTML = '<p class="muted">Loading printings…</p>';
      const all = list || (await sf.printings(card));
      grid.innerHTML = `<h3>Pick the printing</h3><div class="grid">${all
        .map((c, i) => {
          const s = sf.summarize(c);
          return `<button class="print ${c.id === card.id ? 'on' : ''}" data-i="${i}"><img src="${esc(s.imageSmall)}" alt="" loading="lazy"><span>${esc(s.setName)}<br>${esc(s.set)} #${esc(s.collectorNumber)} · ${money(sf.priceUsd(s.prices, 'nonfoil') ?? sf.priceUsd(s.prices, 'foil'))}</span></button>`;
        })
        .join('')}</div>`;
      grid.querySelectorAll('[data-i]').forEach((el) => (el.onclick = () => {
        card = all[Number(el.dataset.i)];
        summary = sf.summarize(card);
        if (!summary.finishes.includes(finish)) finish = summary.finishes[0];
        note = '';
        draw();
        sheetRoot.querySelector('.sheet-panel').scrollTop = 0;
      }));
    };
    document.getElementById('prints').onclick = () => showPrints(null);
    if (options && options.length > 1) showPrints(options);
    else if (openPrints) showPrints(null);
  }
  draw();
}

function priceTable(p) {
  const row = (label, v, fmt) => (v ? `<tr><td>${label}</td><td>${fmt(Number(v))}</td></tr>` : '');
  const rows = [
    row('TCGplayer', p.usd, money),
    row('TCGplayer foil', p.usd_foil, money),
    row('TCGplayer etched', p.usd_etched, money),
    row('Cardmarket', p.eur, euro),
    row('Cardmarket foil', p.eur_foil, euro),
    row('MTGO', p.tix, (n) => `${n.toFixed(2)} tix`),
  ].join('');
  return rows ? `<table class="prices">${rows}</table>` : '<p class="muted">No price listed on Scryfall.</p>';
}

// ---------- collection: binder, decks, trade / sell ----------
async function renderLists() {
  const lists = await db.ensureDefaults();
  const all = await db.getAllEntries();
  const stats = (es) => {
    const count = es.reduce((n, e) => n + e.qty, 0);
    return `${count} card${count === 1 ? '' : 's'} · ${money(es.reduce((n, e) => n + entryValue(e), 0))}`;
  };
  const row = (l) => `<li><a href="#/list/${l.id}"><strong>${esc(l.name)}</strong><span>${stats(all.filter((e) => e.listId === l.id))}</span></a></li>`;
  const decks = lists.filter((l) => l.kind === 'deck');
  view.innerHTML = `
    <div class="pad">
      <header class="page-head"><h1>Collection</h1></header>
      <ul class="lists">
        <li class="all"><a href="#/list/all"><strong>Everything I own</strong><span>${stats(all)}</span></a></li>
        ${lists.filter((l) => l.kind === 'binder').map(row).join('')}
      </ul>
      <header class="page-head sub"><h2>Decks</h2><button class="btn primary small" id="newDeck">New deck</button></header>
      ${decks.length ? `<ul class="lists">${decks.map(row).join('')}</ul>` : '<p class="muted">No decks yet. Make one, then move cards into it from the Binder.</p>'}
      <header class="page-head sub"><h2>For trade or sale</h2></header>
      <ul class="lists">${lists.filter((l) => l.kind === 'trade').map(row).join('')}</ul>
      <div class="export-all">
        <p class="muted">Export everything</p>
        <button class="btn ghost" id="allCsv">CSV</button>
        <button class="btn ghost" id="allXlsx">Excel</button>
      </div>
      <header class="page-head sub"><h2>Scan log</h2></header>
      <div class="scanlog">
        <p class="muted">${await db.countScans()} scans saved on this phone (newest 500 kept). Export it to send for improving the scanner.</p>
        <label class="switch"><input type="checkbox" id="snaps" ${snapshotsOn() ? 'checked' : ''}> Save snapshots of what the camera read</label>
        <div class="export-all">
          <button class="btn ghost" id="logExport">Export scan log</button>
          <button class="btn ghost" id="logClear">Clear</button>
        </div>
      </div>
      <p class="muted small-print">Card data and prices from <a href="https://scryfall.com" target="_blank" rel="noopener">Scryfall</a>, updated daily; prices are estimates. Your collection is stored on this phone, so export now and then as a backup.</p>
    </div>`;
  document.getElementById('snaps').onchange = (ev) => localStorage.setItem('scanSnapshots', ev.target.checked ? '1' : '0');
  document.getElementById('logExport').onclick = async () => {
    const scans = await db.getScans();
    const summary = {
      exportedAt: new Date().toISOString(),
      app: 'Card Ledger',
      userAgent: navigator.userAgent,
      scans: scans.length,
      matched: scans.filter((s) => s.match).length,
      corrected: scans.filter((s) => s.correction).length,
    };
    const blob = new Blob([JSON.stringify({ summary, scans }, null, 1)], { type: 'application/json' });
    deliver(blob, `card-ledger-scan-log-${today()}.json`);
  };
  document.getElementById('logClear').onclick = async () => {
    if (confirm('Clear the scan log? Your cards are not affected.')) { await db.clearScans(); route(); }
  };
  document.getElementById('newDeck').onclick = async () => {
    const name = prompt('Name for the new deck');
    if (name && name.trim()) {
      const id = await db.addList(name.trim(), 'deck');
      location.hash = `#/list/${id}`;
    }
  };
  const withNames = () => all.map((e) => {
    const l = lists.find((x) => x.id === e.listId) || { name: '' };
    return { ...e, listName: placeLabel(l), isCommander: (l.commanders || []).includes(e.id) };
  });
  document.getElementById('allCsv').onclick = () => deliver(new Blob([toCsv(withNames())], { type: 'text/csv' }), `all-cards-${today()}.csv`);
  document.getElementById('allXlsx').onclick = async () => deliver(await toXlsxBlob(withNames()), `all-cards-${today()}.xlsx`);
}

const today = () => new Date().toISOString().slice(0, 10);
const fileSafe = (s) => s.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') || 'list';

async function renderList(id) {
  const lists = await db.ensureDefaults();
  const isAll = Number.isNaN(id);
  const list = isAll ? { name: 'Everything I own', kind: 'all' } : lists.find((l) => l.id === id);
  if (!list) { location.hash = '#/lists'; return; }
  let sort = localStorage.getItem('sort') || 'added';
  const entries = isAll ? await db.getAllEntries() : await db.getEntries(id);
  const placeOf = (e) => placeLabel(lists.find((l) => l.id === e.listId) || { name: '' });

  function draw() {
    const sorted = [...entries].sort((a, b) =>
      sort === 'name' ? a.name.localeCompare(b.name)
        : sort === 'price' ? entryValue(b) - entryValue(a)
          : sort === 'set' ? a.set.localeCompare(b.set) || a.collectorNumber.localeCompare(b.collectorNumber, undefined, { numeric: true })
            : b.addedAt.localeCompare(a.addedAt));
    const count = entries.reduce((n, e) => n + e.qty, 0);
    const total = entries.reduce((n, e) => n + entryValue(e), 0);
    view.innerHTML = `
      <div class="pad">
        <a href="#/lists" class="back">‹ Collection</a>
        <header class="page-head"><h1>${esc(list.name)}</h1>${isAll ? '' : '<button class="btn ghost small" id="more" aria-label="More">⋯</button>'}</header>
        <div class="totals"><div><strong>${count}</strong><span>cards</span></div><div><strong>${money(total)}</strong><span>value</span></div></div>
        <div class="toolbar">
          <select id="sort">
            ${[['added', 'Newest first'], ['name', 'Name'], ['price', 'Value'], ['set', 'Set']].map(([v, t]) => `<option value="${v}" ${v === sort ? 'selected' : ''}>${t}</option>`).join('')}
          </select>
          <button class="btn ghost small" id="csv">CSV</button>
          <button class="btn ghost small" id="xlsx">Excel</button>
          <button class="btn ghost small" id="refresh">Update prices</button>
        </div>
        ${list.kind === 'deck' ? deckBody(list, sorted) : sorted.length ? `<ul class="entries">${sorted
          .map((e) => `<li><a href="#/entry/${e.id}"><img src="${esc(e.imageSmall)}" alt="" loading="lazy"><span class="e-main"><strong>${esc(e.name)}</strong><small>${esc(e.set)} #${esc(e.collectorNumber)}${e.finish !== 'nonfoil' ? ` · ${FINISH_LABEL[e.finish] || e.finish}` : ''}${isAll ? ` · <em>${esc(placeOf(e))}</em>` : ''}</small></span><span class="e-side">${e.qty > 1 ? `<b>×${e.qty}</b>` : ''}<span>${money(sf.priceUsd(e.prices, e.finish))}</span></span></a></li>`)
          .join('')}</ul>` : `<p class="muted empty">${list.kind === 'deck' ? 'No cards in this deck yet. Open a card in the Binder and tap “Move”, or scan straight into this deck.' : 'No cards here yet.'}</p>`}
      </div>`;
    document.getElementById('sort').onchange = (ev) => { sort = ev.target.value; localStorage.setItem('sort', sort); draw(); };
    const isCmd = (e) => (lists.find((l) => l.id === e.listId)?.commanders || []).includes(e.id);
    const rows = () => entries.map((e) => ({ ...e, listName: placeOf(e), isCommander: isCmd(e) }));
    document.getElementById('csv').onclick = () => deliver(new Blob([toCsv(rows())], { type: 'text/csv' }), `${fileSafe(list.name)}-${today()}.csv`);
    document.getElementById('xlsx').onclick = async () => deliver(await toXlsxBlob(rows()), `${fileSafe(list.name)}-${today()}.xlsx`);
    document.getElementById('refresh').onclick = async (ev) => {
      ev.target.disabled = true;
      ev.target.textContent = 'Updating…';
      try {
        const fresh = await sf.refreshCards([...new Set(entries.map((e) => e.scryfallId))]);
        for (const e of entries) {
          const c = fresh.get(e.scryfallId);
          if (c) { e.prices = c.prices; e.pricesUpdatedAt = new Date().toISOString(); await db.putEntry(e); }
        }
        toast('Prices updated');
      } catch (err) {
        toast(`Couldn't update: ${err.message}`);
      }
      draw();
    };
    if (isAll) return;
    document.getElementById('more').onclick = () => {
      sheetRoot.classList.add('open');
      sheetRoot.innerHTML = `<div class="sheet-backdrop" data-close></div><div class="sheet-panel menu">
        <button class="btn ghost wide" id="rename">Rename</button>
        ${list.kind === 'deck' ? '<button class="btn ghost wide" id="del">Take deck apart (cards back to Binder)</button><button class="btn danger wide" id="delAll">Delete deck and its cards</button>' : ''}
        <button class="btn wide" data-close>Cancel</button></div>`;
      sheetRoot.querySelectorAll('[data-close]').forEach((el) => (el.onclick = closeSheet));
      document.getElementById('rename').onclick = async () => {
        const name = prompt('New name', list.name);
        if (name && name.trim()) { await db.renameList(id, name.trim()); route(); }
      };
      if (list.kind !== 'deck') return;
      document.getElementById('del').onclick = async () => {
        if (confirm(`Remove the deck “${list.name}” and put its ${count} cards back in the Binder?`)) {
          await db.deleteList(id);
          location.hash = '#/lists';
        }
      };
      document.getElementById('delAll').onclick = async () => {
        if (confirm(`Delete “${list.name}” AND its ${count} cards from your collection? This can't be undone.`)) {
          await db.deleteList(id, { dropCards: true });
          location.hash = '#/lists';
        }
      };
    };
  }
  draw();
}

const TYPE_GROUPS = ['Land', 'Creature', 'Planeswalker', 'Battle', 'Instant', 'Sorcery', 'Artifact', 'Enchantment'];
const GROUP_ORDER = ['Creature', 'Planeswalker', 'Battle', 'Instant', 'Sorcery', 'Artifact', 'Enchantment', 'Land', 'Other'];
const groupOf = (e) => TYPE_GROUPS.find((t) => (e.typeLine || '').split('—')[0].includes(t)) || 'Other';
const COLOR_NAME = { W: 'White', U: 'Blue', B: 'Black', R: 'Red', G: 'Green' };

function entryRow(e) {
  return `<li><a href="#/entry/${e.id}"><img src="${esc(e.imageSmall)}" alt="" loading="lazy"><span class="e-main"><strong>${esc(e.name)}</strong><small>${esc(e.set)} #${esc(e.collectorNumber)}${e.finish !== 'nonfoil' ? ` · ${FINISH_LABEL[e.finish] || e.finish}` : ''}</small></span><span class="e-side">${e.qty > 1 ? `<b>×${e.qty}</b>` : ''}<span>${money(sf.priceUsd(e.prices, e.finish))}</span></span></a></li>`;
}

/** A Commander deck: commander(s) on top, then the other cards grouped by type. */
function deckBody(list, entries) {
  const cmdIds = list.commanders || [];
  const commanders = cmdIds.map((id) => entries.find((e) => e.id === id)).filter(Boolean);
  const rest = entries.filter((e) => !cmdIds.includes(e.id));
  const total = entries.reduce((n, e) => n + e.qty, 0);
  const identity = [...new Set(commanders.flatMap((c) => c.colorIdentity || []))];
  const pips = identity.length ? identity.map((c) => `<span class="pip pip-${c}" title="${COLOR_NAME[c]}">${c}</span>`).join('') : '<span class="pip pip-C" title="Colorless">C</span>';
  const head = commanders.length
    ? `<div class="commander">${commanders.map((c) => `<a href="#/entry/${c.id}"><img src="${esc(c.imageNormal)}" alt="${esc(c.name)}"></a>`).join('')}
        <div><p class="label">Commander</p><h2>${commanders.map((c) => esc(c.name)).join(' & ')}</h2><p class="pips">${pips}</p><p class="muted">${total} / 100 cards</p></div></div>`
    : `<div class="commander empty"><p><strong>No commander set.</strong> Open a card in this deck and tap “Set as commander”.</p><p class="muted">${total} / 100 cards</p></div>`;
  const groups = GROUP_ORDER.map((g) => {
    const es = rest.filter((e) => groupOf(e) === g);
    if (!es.length) return '';
    const n = es.reduce((k, e) => k + e.qty, 0);
    return `<h3 class="group">${g === 'Other' ? 'Other' : g === 'Sorcery' ? 'Sorceries' : g + 's'} <span class="muted">(${n})</span></h3><ul class="entries">${es.map(entryRow).join('')}</ul>`;
  }).join('');
  return head + (groups || '<p class="muted empty">No other cards in this deck yet. Open a card in the Binder and tap “Move to deck”, or scan straight into this deck.</p>');
}

// ---------- one saved card ----------
async function renderEntry(id) {
  const e = await db.getEntry(id);
  if (!e) { history.back(); return; }
  const places = await db.ensureDefaults();
  const here = places.find((l) => l.id === e.listId) || { name: '', kind: 'binder' };
  const binder = places.find((l) => l.kind === 'binder');
  const trade = places.find((l) => l.kind === 'trade');
  const price = sf.priceUsd(e.prices, e.finish);
  view.innerHTML = `
    <div class="pad">
      <a href="#/list/${e.listId}" class="back">‹ ${esc(here.name)}</a>
      <div class="entry">
        <img class="card-img large" src="${esc(e.imageNormal)}" alt="${esc(e.name)}">
        <h1>${esc(e.name)}</h1>
        <p>${esc(e.setName)} <span class="muted">· ${esc(e.set)} #${esc(e.collectorNumber)} · ${esc(e.rarity)}</span></p>
        <div class="totals"><div><strong>${money(price)}</strong><span>each (${FINISH_LABEL[e.finish] || e.finish})</span></div><div><strong>${money(entryValue(e))}</strong><span>for ${e.qty}</span></div></div>
        ${priceTable(e.prices)}
        <p class="muted small-print">Prices as of ${new Date(e.pricesUpdatedAt).toLocaleDateString()}.</p>
        <div class="choose">
          <div class="seg">${e.finishes.map((f) => `<button data-finish="${f}" class="${f === e.finish ? 'on' : ''}">${FINISH_LABEL[f] || f}</button>`).join('')}</div>
          <div class="qty"><button data-q="-1">−</button><span>${e.qty}</span><button data-q="1">+</button></div>
        </div>
        <div class="where">
          <p>Where it is: <strong>${esc(placeLabel(here))}</strong></p>
          <div class="where-buttons">
            <button class="btn primary" id="toDeck">Move to deck…</button>
            ${here.kind !== 'binder' ? '<button class="btn ghost" id="toBinder">Back to Binder</button>' : ''}
            ${here.kind !== 'trade' ? '<button class="btn ghost" id="toTrade">Trade / Sell</button>' : ''}
          </div>
          ${here.kind === 'deck' ? `<button class="btn ${(here.commanders || []).includes(e.id) ? 'ghost' : 'primary'} wide" id="cmd">${(here.commanders || []).includes(e.id) ? 'Remove as commander' : 'Set as commander'}</button>` : ''}
        </div>
        <div class="links">
          <a class="btn ghost" href="${esc(e.scryfallUri)}" target="_blank" rel="noopener">View on Scryfall</a>
          ${e.tcgplayerUri ? `<a class="btn ghost" href="${esc(e.tcgplayerUri)}" target="_blank" rel="noopener">Buy on TCGplayer</a>` : ''}
        </div>
        <button class="btn primary wide" id="changeSet">Change set</button>
        <a class="btn ghost wide" href="#/search?fix=${e.id}">Wrong card? Fix it</a>
        <button class="btn danger wide" id="remove">Remove from list</button>
      </div>
    </div>`;
  view.querySelectorAll('.entry [data-finish]').forEach((el) => (el.onclick = async () => { e.finish = el.dataset.finish; await db.putEntry(e); route(); }));
  view.querySelectorAll('[data-q]').forEach((el) => (el.onclick = async () => { e.qty = Math.max(1, e.qty + Number(el.dataset.q)); await db.putEntry(e); route(); }));
  document.getElementById('changeSet').onclick = async () => {
    const card = await sf.cardById(e.scryfallId).catch(() => null);
    if (!card) { toast('Couldn’t load this card’s printings'); return; }
    openCardSheet(card, { fixEntryId: e.id, openPrints: true, note: 'Pick the set your copy is from.' });
  };
  const cmd = document.getElementById('cmd');
  if (cmd) cmd.onclick = async () => {
    const on = !(here.commanders || []).includes(e.id);
    await db.setCommander(here.id, e.id, on);
    toast(on ? `${e.name} is the commander of ${here.name}` : 'Commander removed');
    route();
  };
  const go = (toId) => openMoveSheet(e, places, toId);
  document.getElementById('toDeck').onclick = () => go(null);
  const tb = document.getElementById('toBinder');
  if (tb) tb.onclick = () => go(binder.id);
  const tt = document.getElementById('toTrade');
  if (tt) tt.onclick = () => go(trade.id);
  document.getElementById('remove').onclick = async () => {
    if (confirm(`Remove ${e.name} from this list?`)) { await db.deleteEntry(e.id); location.hash = `#/list/${e.listId}`; }
  };
}

/** Ask how many copies to move and (for decks) which deck, then move them. */
function openMoveSheet(e, places, toId) {
  let n = e.qty;
  let target = toId;
  const decks = places.filter((l) => l.kind === 'deck' && l.id !== e.listId);
  function draw() {
    const dest = places.find((l) => l.id === target);
    sheetRoot.classList.add('open');
    sheetRoot.innerHTML = `<div class="sheet-backdrop" data-close></div><div class="sheet-panel menu">
      <h3>${dest ? `Move to ${esc(placeLabel(dest))}` : 'Move to which deck?'}</h3>
      ${toId == null ? `<div class="deck-pick">${decks.map((d) => `<button class="btn ${d.id === target ? 'primary' : 'ghost'}" data-deck="${d.id}">${esc(d.name)}</button>`).join('')}<button class="btn ghost" id="newDeck">+ New deck</button></div>` : ''}
      ${e.qty > 1 ? `<div class="choose"><span>Copies</span><div class="qty"><button data-q="-1">−</button><span>${n}</span><button data-q="1">+</button></div></div>` : ''}
      <button class="btn primary big wide" id="doMove" ${dest ? '' : 'disabled'}>Move ${n} ${n === 1 ? 'copy' : 'copies'}</button>
      <button class="btn wide" data-close>Cancel</button></div>`;
    sheetRoot.querySelectorAll('[data-close]').forEach((el) => (el.onclick = closeSheet));
    sheetRoot.querySelectorAll('[data-deck]').forEach((el) => (el.onclick = () => { target = Number(el.dataset.deck); draw(); }));
    sheetRoot.querySelectorAll('[data-q]').forEach((el) => (el.onclick = () => { n = Math.min(e.qty, Math.max(1, n + Number(el.dataset.q))); draw(); }));
    const nd = document.getElementById('newDeck');
    if (nd) nd.onclick = async () => {
      const name = prompt('Name for the new deck');
      if (!name || !name.trim()) return;
      const id = await db.addList(name.trim(), 'deck');
      const fresh = { id, name: name.trim(), kind: 'deck' };
      places.push(fresh);
      decks.push(fresh);
      target = id;
      draw();
    };
    document.getElementById('doMove').onclick = async () => {
      const moved = await db.moveCopies(e.id, target, n);
      closeSheet();
      toast(`Moved ${n} to ${placeLabel(places.find((l) => l.id === target))}`);
      location.hash = `#/entry/${moved.id}`;
    };
  }
  draw();
}

// ---------- search by name ----------
async function renderSearch(params = new URLSearchParams()) {
  const fixEntryId = Number(params.get('fix')) || null;
  const logId = Number(params.get('log')) || null;
  const fixing = fixEntryId ? await db.getEntry(fixEntryId) : null;
  view.innerHTML = `
    <div class="pad">
      <header class="page-head"><h1>${fixing ? 'Fix a card' : 'Search'}</h1></header>
      ${fixing ? `<p class="note">Replacing <strong>${esc(fixing.name)}</strong> (${esc(fixing.set)} #${esc(fixing.collectorNumber)}). Search for the right card.</p>` : ''}
      <input id="q" type="search" placeholder="Card name" autocomplete="off" autocorrect="off" spellcheck="false" autocapitalize="off" enterkeyhint="search">
      <ul id="suggest" class="suggest"></ul>
    </div>`;
  const q = document.getElementById('q');
  const list = document.getElementById('suggest');
  let t;
  q.oninput = () => {
    clearTimeout(t);
    t = setTimeout(async () => {
      const names = await sf.autocomplete(q.value).catch(() => []);
      list.innerHTML = names.map((n) => `<li><button data-n="${esc(n)}">${esc(n)}</button></li>`).join('');
      list.querySelectorAll('[data-n]').forEach((el) => (el.onclick = () => pick(el.dataset.n)));
    }, 250);
  };
  q.onkeydown = (ev) => { if (ev.key === 'Enter' && q.value.trim()) pick(q.value.trim()); };
  // Use exactly the name typed or tapped. Only if no card has that exact name, offer the closest names to tap.
  async function pick(name) {
    const card = await sf.cardByExactName(name);
    if (!card) {
      const names = await sf.autocomplete(name).catch(() => []);
      if (!names.length) { toast(`No card named “${name}”`); return; }
      list.innerHTML = `<li class="muted">No card is named exactly “${esc(name)}”. Did you mean:</li>` + names.map((n) => `<li><button data-n="${esc(n)}">${esc(n)}</button></li>`).join('');
      list.querySelectorAll('[data-n]').forEach((el) => (el.onclick = () => pick(el.dataset.n)));
      return;
    }
    openCardSheet(card, { note: 'Tap “Other printings” to pick the exact set.', logId, fromSearch: !!logId, fixEntryId });
  }
  q.focus();
}

// ---------- start ----------
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
route();

// Handy for testing in a desktop browser during development.
if (import.meta.env.DEV) window.__debug = { ocr, sf, cleanName, parseCollectorInfo };
