// The AI art recognizer: a small image model (MobileNetV3, run by ONNX Runtime in the browser) turns the card's
// art into 256 numbers, which are compared with the same numbers for every artwork on Scryfall (public/emb, built
// by scripts/embeddings/build.py). The picture recipe here must match art_input() in that script.
import { REF_W, REF_H, ART } from './fingerprint.js';

let aiPromise = null;

/** Load the model and the art list once. Resolves to null if they aren't available. */
export function loadAi() {
  if (!aiPromise) {
    aiPromise = (async () => {
      if (localStorage.getItem('recognizer') === 'fingerprint') return null;
      const base = new URL('emb/', document.baseURI).href;
      // meta.json is always checked fresh; the other files carry its build date, so a phone never mixes
      // last week's model with this week's art list.
      const meta = await fetch(`${base}meta.json`, { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : null));
      if (!meta) return null;
      const ort = await import('onnxruntime-web/wasm');
      ort.env.wasm.numThreads = 1; // GitHub Pages can't enable the cross-origin isolation threads need
      const [model, bin, cards] = await Promise.all([
        fetch(`${base}model.onnx?v=${meta.built}`).then((r) => r.arrayBuffer()),
        fetch(`${base}emb.bin?v=${meta.built}`).then((r) => r.arrayBuffer()),
        fetch(`${base}cards.json?v=${meta.built}`).then((r) => r.json()),
      ]);
      const session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
      const [inH, inW] = meta.input || [192, 256];
      return { ort, session, emb: new Int8Array(bin), dims: meta.dims, cards, meta, inW, inH };
    })().catch((err) => {
      console.warn('AI recognizer unavailable', err);
      return null;
    });
  }
  return aiPromise;
}

const card = document.createElement('canvas');
card.width = REF_W;
card.height = REF_H;
const art = document.createElement('canvas');

/** The 256 numbers for the card at rect r in the camera picture (or any drawable). */
export async function embed(ai, source, r) {
  const cctx = card.getContext('2d');
  cctx.imageSmoothingQuality = 'high';
  cctx.drawImage(source, r.x, r.y, r.w, r.h, 0, 0, REF_W, REF_H);
  const IN_W = ai.inW;
  const IN_H = ai.inH;
  if (art.width !== IN_W || art.height !== IN_H) { art.width = IN_W; art.height = IN_H; }
  const actx = art.getContext('2d', { willReadFrequently: true });
  actx.imageSmoothingQuality = 'high';
  actx.drawImage(card, ART.x * REF_W, ART.y * REF_H, ART.w * REF_W, ART.h * REF_H, 0, 0, IN_W, IN_H);
  const px = actx.getImageData(0, 0, IN_W, IN_H).data;
  const n = IN_W * IN_H;
  const x = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    x[i] = px[i * 4] / 255;
    x[n + i] = px[i * 4 + 1] / 255;
    x[2 * n + i] = px[i * 4 + 2] / 255;
  }
  const out = await ai.session.run({ image: new ai.ort.Tensor('float32', x, [1, 3, IN_H, IN_W]) });
  return out.embedding.data;
}

/** Similarity (−1..1) of an embedding with artwork i. */
function sim(ai, e, i) {
  const d = ai.dims;
  const o = i * d;
  let s = 0;
  for (let k = 0; k < d; k++) s += e[k] * ai.emb[o + k];
  return s / 127;
}

/** The k closest artworks, as { index, distance } with distance = (1 − similarity) × 100. */
export function nearestAi(ai, e, k = 8) {
  const count = ai.emb.length / ai.dims;
  const best = [];
  for (let i = 0; i < count; i++) {
    const s = sim(ai, e, i);
    if (best.length < k || s > best[best.length - 1].s) {
      best.push({ index: i, s });
      best.sort((a, b) => b.s - a.s);
      if (best.length > k) best.pop();
    }
  }
  return best.map((b) => ({ index: b.index, distance: (1 - b.s) * 100 }));
}

/** Closest artwork among one card name's artworks. */
export function closestAiForName(ai, name, e) {
  if (!ai.byName) {
    ai.byName = new Map();
    ai.cards.forEach(([n], i) => {
      const key = n.toLowerCase();
      if (!ai.byName.has(key)) ai.byName.set(key, []);
      ai.byName.get(key).push(i);
    });
  }
  const names = [name, ...String(name).split(' // ')].map((n) => n.toLowerCase());
  const indices = [...new Set(names.flatMap((n) => ai.byName.get(n) || []))];
  let best = null;
  for (const i of indices) {
    const d = (1 - sim(ai, e, i)) * 100;
    if (!best || d < best.distance) best = { index: i, distance: d };
  }
  if (!best) return null;
  const [n, set, number] = ai.cards[best.index];
  return { name: n, set, number, distance: Math.round(best.distance * 10) / 10, artworks: indices.length };
}
