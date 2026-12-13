// Art fingerprints: a tiny summary of what the top half of a card looks like (its art), used to recognize
// cards by picture instead of by reading text. The same code runs in the weekly build (on Scryfall's images)
// and in the app (on the camera picture), so both sides compute fingerprints exactly the same way.

/** Size every card image is scaled to before fingerprinting (Scryfall's "small" image size). */
export const REF_W = 146;
export const REF_H = 204;

/** The part of the card that is fingerprinted, as fractions of its width and height: the art window. */
export const ART = { x: 0.08, y: 0.11, w: 0.84, h: 0.45 };

/** Bytes per fingerprint: 8 + 8 bytes of shape (two difference hashes) and 12 bytes of colour. */
export const FP_BYTES = 28;

// Average brightness and colour over a gx by gy grid laid across the art window.
function grid(rgba, w, h, gx, gy) {
  const n = gx * gy;
  const lum = new Float32Array(n);
  const r = new Float32Array(n);
  const g = new Float32Array(n);
  const b = new Float32Array(n);
  const x0 = ART.x * w;
  const y0 = ART.y * h;
  const cw = (ART.w * w) / gx;
  const ch = (ART.h * h) / gy;
  for (let j = 0; j < gy; j++) {
    const ya = Math.floor(y0 + j * ch);
    const yb = Math.max(ya + 1, Math.floor(y0 + (j + 1) * ch));
    for (let i = 0; i < gx; i++) {
      const xa = Math.floor(x0 + i * cw);
      const xb = Math.max(xa + 1, Math.floor(x0 + (i + 1) * cw));
      let sr = 0, sg = 0, sb = 0, cnt = 0;
      for (let y = ya; y < yb; y++) {
        let p = (y * w + xa) * 4;
        for (let x = xa; x < xb; x++, p += 4) { sr += rgba[p]; sg += rgba[p + 1]; sb += rgba[p + 2]; cnt++; }
      }
      const k = j * gx + i;
      r[k] = sr / cnt;
      g[k] = sg / cnt;
      b[k] = sb / cnt;
      lum[k] = 0.299 * r[k] + 0.587 * g[k] + 0.114 * b[k];
    }
  }
  return { lum, r, g, b };
}

/**
 * Fingerprint a card picture given as RGBA pixels of size w x h, where the card fills the whole picture
 * (scale it to REF_W x REF_H first for the most consistent results).
 */
export function fingerprint(rgba, w, h) {
  const out = new Uint8Array(FP_BYTES);
  // Shape: is each cell brighter than its neighbour to the right (bytes 0-7) and below (bytes 8-15)?
  const a = grid(rgba, w, h, 9, 8).lum;
  for (let y = 0; y < 8; y++) {
    let byte = 0;
    for (let x = 0; x < 8; x++) byte = (byte << 1) | (a[y * 9 + x] > a[y * 9 + x + 1] ? 1 : 0);
    out[y] = byte;
  }
  const v = grid(rgba, w, h, 8, 9).lum;
  for (let y = 0; y < 8; y++) {
    let byte = 0;
    for (let x = 0; x < 8; x++) byte = (byte << 1) | (v[y * 8 + x] > v[(y + 1) * 8 + x] ? 1 : 0);
    out[8 + y] = byte;
  }
  // Colour: red, green and blue of each quarter, relative to the overall brightness (so lighting matters less).
  const c = grid(rgba, w, h, 2, 2);
  let mean = 0;
  for (let k = 0; k < 4; k++) mean += c.lum[k];
  mean = Math.max(8, mean / 4);
  for (let k = 0; k < 4; k++) {
    out[16 + k * 3] = Math.min(255, Math.round((c.r[k] / mean) * 100));
    out[17 + k * 3] = Math.min(255, Math.round((c.g[k] / mean) * 100));
    out[18 + k * 3] = Math.min(255, Math.round((c.b[k] / mean) * 100));
  }
  return out;
}

const POP = new Uint8Array(256);
for (let i = 1; i < 256; i++) POP[i] = POP[i >> 1] + (i & 1);

/** How different two fingerprints are: differing shape bits, plus a weighted colour difference. Lower is closer. */
export function distance(a, aOff, b, bOff, colorWeight = 0.1) {
  let d = 0;
  for (let i = 0; i < 16; i++) d += POP[a[aOff + i] ^ b[bOff + i]];
  let c = 0;
  for (let i = 16; i < FP_BYTES; i++) c += Math.abs(a[aOff + i] - b[bOff + i]);
  return d + c * colorWeight;
}

/** The k closest fingerprints in a packed list. Returns [{ index, distance }], closest first. */
export function nearest(db, fp, k = 5, colorWeight = 0.1) {
  const count = db.length / FP_BYTES;
  const best = [];
  for (let i = 0; i < count; i++) {
    const d = distance(db, i * FP_BYTES, fp, 0, colorWeight);
    if (best.length < k || d < best[best.length - 1].distance) {
      best.push({ index: i, distance: d });
      best.sort((x, y) => x.distance - y.distance);
      if (best.length > k) best.pop();
    }
  }
  return best;
}
