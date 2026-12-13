// Reads text off the camera picture, on the phone, using Tesseract (no account or server needed).
import { createWorker, PSM } from 'tesseract.js';

// The engine files are served by the app itself (copied into public/tesseract by scripts/copy-ocr.js).
const base = new URL('tesseract/', document.baseURI).href;

// Two readers that work at the same time: one set up for the title line, one for the small print block.
const readers = {};

function reader(kind) {
  if (!readers[kind]) {
    readers[kind] = createWorker('eng', 1, {
      workerPath: `${base}worker.min.js`,
      corePath: base,
      langPath: base,
      workerBlobURL: false,
    }).then(async (w) => {
      await w.setParameters({
        tessedit_pageseg_mode: kind === 'name' ? PSM.SINGLE_LINE : PSM.SINGLE_BLOCK,
        preserve_interword_spaces: '1',
      });
      return w;
    });
    readers[kind].catch(() => { delete readers[kind]; });
  }
  return readers[kind];
}

export const warmUp = () => Promise.all([reader('name'), reader('bottom')]);

async function read(kind, canvas) {
  const { data } = await (await reader(kind)).recognize(canvas);
  return { text: data.text || '', confidence: data.confidence || 0 };
}

/** Read a region. Only if nothing usable comes back, try once more with light and dark swapped. */
async function readBest(kind, canvas) {
  const first = await read(kind, canvas);
  if (/[A-Za-z0-9]{3}/.test(first.text)) return first.text;
  const second = await read(kind, invert(canvas));
  return second.confidence > first.confidence ? second.text : first.text;
}

// The title is read as one line (block mode misses short names like "Sol Ring"); the small print as a block.
export const readNameLine = (canvas) => readBest('name', canvas);
export const readBottomText = (canvas) => readBest('bottom', canvas);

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
const BOTTOM_BOX = { x: 0.0, y: 0.875, w: 0.56, h: 0.125 };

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

/** Crop the title bar and the bottom-left small print out of the current camera picture. */
export function captureRegions(video, guide) {
  const card = guideInVideo(video, guide);
  return {
    name: cropFrom(video, card, NAME_BOX, 110),
    bottom: cropFrom(video, card, BOTTOM_BOX, 150),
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
