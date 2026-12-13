// Reads text off the camera picture, on the phone, using Tesseract (no account or server needed).
import { createWorker, PSM } from 'tesseract.js';

let workerPromise;

// The engine files are served by the app itself (copied into public/tesseract by scripts/copy-ocr.js).
const base = new URL('tesseract/', document.baseURI).href;

export function warmUp() {
  if (!workerPromise) {
    workerPromise = createWorker('eng', 1, {
      workerPath: `${base}worker.min.js`,
      corePath: base,
      langPath: base,
      workerBlobURL: false,
    });
    workerPromise.catch(() => { workerPromise = null; });
  }
  return workerPromise;
}

let queue = Promise.resolve();

// One read at a time (the engine handles a single image at once).
function read(canvas, psm = PSM.SINGLE_BLOCK, whitelist = '') {
  const job = queue.then(async () => {
    const worker = await warmUp();
    await worker.setParameters({ tessedit_pageseg_mode: psm, tessedit_char_whitelist: whitelist, preserve_interword_spaces: '1' });
    const { data } = await worker.recognize(canvas);
    return { text: data.text || '', confidence: data.confidence || 0 };
  });
  queue = job.catch(() => {});
  return job;
}

/** Read a region. Only if nothing usable comes back, try once more with light and dark swapped. */
async function readBest(canvas, psm, whitelist = '') {
  const first = await read(canvas, psm, whitelist);
  if (/[A-Za-z0-9]{3}/.test(first.text)) return first.text;
  const second = await read(invert(canvas), psm, whitelist);
  return second.confidence > first.confidence ? second.text : first.text;
}

// The title is read as one line (block mode misses short names like "Sol Ring"); the small print as a block.
export const readNameLine = (canvas) => readBest(canvas, PSM.SINGLE_LINE);
// The small print only ever holds capitals, digits and a few marks, so limit the reader to those.
export const readBottomText = (canvas) => readBest(canvas, PSM.SINGLE_BLOCK, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/.•* ');

/** How sharp a crop is (variance of the Laplacian): blurry pictures score low. */
export function sharpness(canvas) {
  const w = canvas.width;
  const h = canvas.height;
  const d = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
  let sum = 0;
  let sum2 = 0;
  let n = 0;
  for (let y = 1; y < h - 1; y += 2) {
    for (let x = 1; x < w - 1; x += 2) {
      const i = (y * w + x) * 4;
      const v = 4 * d[i] - d[i - 4] - d[i + 4] - d[i - w * 4] - d[i + w * 4];
      sum += v;
      sum2 += v * v;
      n++;
    }
  }
  const mean = sum / n;
  return sum2 / n - mean * mean;
}

/** Take a few pictures a moment apart and keep the sharpest, so a shaky hand or refocusing camera doesn't spoil the read. */
export async function captureSharpest(video, guide, shots = 3, gapMs = 70) {
  let best = null;
  for (let i = 0; i < shots; i++) {
    if (i) await new Promise((r) => setTimeout(r, gapMs));
    const crops = captureRegions(video, guide);
    crops.sharpness = Math.round(sharpness(crops.bottom));
    if (!best || crops.sharpness > best.sharpness) best = crops;
  }
  return best;
}

function invert(src) {
  const c = document.createElement('canvas');
  c.width = src.width;
  c.height = src.height;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(src, 0, 0);
  const img = ctx.getImageData(0, 0, c.width, c.height);
  for (let i = 0; i < img.data.length; i += 4) {
    img.data[i] = img.data[i + 1] = img.data[i + 2] = 255 - img.data[i];
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

// Where things sit on a card, as fractions of its width and height, with slack so the aim needn't be exact.
const NAME_BOX = { x: 0.03, y: 0.01, w: 0.76, h: 0.13 };
const BOTTOM_BOX = { x: -0.015, y: 0.86, w: 0.6, h: 0.15 };

/** Map the on-screen guide frame to pixels in the camera picture (the video fills its box, cropped). */
export function guideInVideo(video, guide) {
  const vb = video.getBoundingClientRect();
  const gb = guide.getBoundingClientRect();
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const scale = Math.max(vb.width / vw, vb.height / vh);
  const ox = (vb.width - vw * scale) / 2;
  const oy = (vb.height - vh * scale) / 2;
  return {
    x: (gb.left - vb.left - ox) / scale,
    y: (gb.top - vb.top - oy) / scale,
    w: gb.width / scale,
    h: gb.height / scale,
  };
}

function cropFrom(video, card, box, targetHeight) {
  const sx = card.x + box.x * card.w;
  const sy = card.y + box.y * card.h;
  const sw = box.w * card.w;
  const sh = box.h * card.h;
  const scale = Math.max(1, targetHeight / sh);
  const c = document.createElement('canvas');
  c.width = Math.round(sw * scale);
  c.height = Math.round(sh * scale);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, c.width, c.height);
  cleanUp(ctx, c.width, c.height);
  return c;
}

// Grey scale, stretch the contrast, and flip to dark-on-light if the text is light (black borders, dark frames).
function cleanUp(ctx, w, h) {
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  const hist = new Uint32Array(256);
  for (let i = 0; i < d.length; i += 4) {
    const g = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
    d[i] = g;
    hist[g | 0]++;
  }
  const n = w * h;
  let lo = 0, hi = 255, acc = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc > n * 0.02) { lo = v; break; } }
  acc = 0;
  for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc > n * 0.02) { hi = v; break; } }
  // Text is the minority of pixels, so if most of the area is dark, the text is probably light: flip it.
  let median = 0;
  acc = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n / 2) { median = v; break; } }
  const invert = median < (lo + hi) / 2;
  const range = Math.max(1, hi - lo);
  for (let i = 0; i < d.length; i += 4) {
    let g = ((d[i] - lo) * 255) / range;
    g = g < 0 ? 0 : g > 255 ? 255 : g;
    if (invert) g = 255 - g;
    d[i] = d[i + 1] = d[i + 2] = g;
  }
  ctx.putImageData(img, 0, 0);
}

/** The part of the camera picture that is visible on screen, in camera pixels. */
export function visibleInVideo(video) {
  const vb = video.getBoundingClientRect();
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const scale = Math.max(vb.width / vw, vb.height / vh);
  const w = vb.width / scale;
  const h = vb.height / scale;
  return { x: (vw - w) / 2, y: (vh - h) / 2, w, h };
}

const CARD_RATIO = 88 / 63;

/**
 * Find a card's outline in part of a picture, so the card doesn't have to be lined up with the frame.
 * Looks for four strong straight edges that form a card-shaped rectangle. Returns it in source pixels, or null.
 */
export function findCardRect(source, area) {
  const S = 200; // work on a small copy: fast, and smooths away fine detail
  const k = S / Math.max(area.w, area.h);
  const W = Math.max(20, Math.round(area.w * k));
  const H = Math.max(20, Math.round(area.h * k));
  const c = findCardRect.canvas || (findCardRect.canvas = document.createElement('canvas'));
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, area.x, area.y, area.w, area.h, 0, 0, W, H);
  const d = ctx.getImageData(0, 0, W, H).data;
  const g = new Float32Array(W * H);
  for (let i = 0, j = 0; j < g.length; i += 4, j++) g[j] = d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
  // Edge strength across columns (gx) and across rows (gy).
  const gx = new Float32Array(W * H);
  const gy = new Float32Array(W * H);
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      gx[i] = Math.abs(g[i + 1] - g[i - 1]);
      gy[i] = Math.abs(g[i + W] - g[i - W]);
    }
  }
  const colProfile = new Float32Array(W);
  const rowProfile = new Float32Array(H);
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) { colProfile[x] += gx[y * W + x]; rowProfile[y] += gy[y * W + x]; }
  const cols = peaks(colProfile, 10);
  const rows = peaks(rowProfile, 10);
  // Average edge strength along one side (a little slack either side of the line, for slight tilt).
  const vSide = (x, y0, y1) => {
    let s = 0;
    for (let y = y0; y <= y1; y++) {
      const i = y * W + x;
      s += Math.max(gx[i], x > 1 ? gx[i - 1] : 0, x < W - 2 ? gx[i + 1] : 0);
    }
    return s / (y1 - y0 + 1);
  };
  const hSide = (y, x0, x1) => {
    let s = 0;
    for (let x = x0; x <= x1; x++) {
      const i = y * W + x;
      s += Math.max(gy[i], y > 1 ? gy[i - W] : 0, y < H - 2 ? gy[i + W] : 0);
    }
    return s / (x1 - x0 + 1);
  };
  const found = [];
  for (const l of cols) for (const r of cols) {
    const w = r - l;
    if (w < W * 0.3) continue;
    for (const t of rows) for (const b of rows) {
      const h = b - t;
      if (h < H * 0.3 || Math.abs(h / w - CARD_RATIO) > 0.07 * CARD_RATIO) continue;
      // Check the middle 80% of each side, so rounded corners don't count against it.
      const my = Math.round(h * 0.1);
      const mx = Math.round(w * 0.1);
      const score = Math.min(vSide(l, t + my, b - my), vSide(r, t + my, b - my), hSide(t, l + mx, r - mx), hSide(b, l + mx, r - mx));
      if (score > 14) found.push({ l, r, t, b, score, area: w * h }); // weaker than 14 isn't a clear edge
    }
  }
  if (!found.length) return null;
  // The card's own frame also makes a rectangle inside the card. Of the clear rectangles, take the outermost.
  const top = Math.max(...found.map((f) => f.score));
  const best = found.filter((f) => f.score >= top * 0.5).sort((a, b) => b.area - a.area)[0];
  return { x: area.x + best.l / k, y: area.y + best.t / k, w: (best.r - best.l) / k, h: (best.b - best.t) / k };
}

/** Positions of the strongest local peaks in a profile. */
function peaks(profile, n) {
  const out = [];
  for (let i = 2; i < profile.length - 2; i++) {
    const v = profile[i];
    if (v >= profile[i - 1] && v >= profile[i + 1] && v >= profile[i - 2] && v >= profile[i + 2]) out.push(i);
  }
  return out.sort((a, b) => profile[b] - profile[a]).slice(0, n);
}

/**
 * Crop the title bar and the bottom-left small print out of the current camera picture.
 * Uses the card's own outline when it can find one, otherwise the on-screen frame.
 */
export function captureRegions(video, guide) {
  const found = findCardRect(video, visibleInVideo(video));
  const card = found || guideInVideo(video, guide);
  return { located: found ? 'edges' : 'frame', ...regionsFromRect(video, card) };
}

/** The title bar and small-print crops for a card at a known place in the picture. */
export function regionsFromRect(source, card) {
  return {
    card,
    name: cropFrom(source, card, NAME_BOX, 140),
    bottom: cropFrom(source, card, BOTTOM_BOX, 170),
  };
}

/** A small JPEG copy of a crop, for the scan log's optional snapshots. */
export function snapshot(canvas, maxWidth = 480) {
  const scale = Math.min(1, maxWidth / canvas.width);
  const c = document.createElement('canvas');
  c.width = Math.round(canvas.width * scale);
  c.height = Math.round(canvas.height * scale);
  c.getContext('2d').drawImage(canvas, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.7);
}

/** A tiny grey thumbnail of the card area, used to notice when a new card has been put down. */
export function signature(video, guide) {
  const card = guideInVideo(video, guide);
  const c = signature.canvas || (signature.canvas = document.createElement('canvas'));
  c.width = 24;
  c.height = 34;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, card.x, card.y, card.w, card.h, 0, 0, 24, 34);
  const d = ctx.getImageData(0, 0, 24, 34).data;
  const out = new Uint8Array(24 * 34);
  for (let i = 0, j = 0; i < d.length; i += 4, j++) out[j] = (d[i] + d[i + 1] + d[i + 2]) / 3;
  return out;
}

export function difference(a, b) {
  if (!a || !b) return 255;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
  return s / a.length;
}
