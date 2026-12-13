// Scores today's art fingerprints on the same camera-like test pictures the AI recognizer was checked on,
// so the two can be compared fairly. Needs public/fp (from npm run fingerprints) and public/emb/test.
import { readFileSync, appendFileSync } from 'node:fs';
import sharp from 'sharp';
import { fingerprint, nearest, REF_W, REF_H } from '../../src/fingerprint.js';

const bin = new Uint8Array(readFileSync('public/fp/fp.bin'));
const cards = JSON.parse(readFileSync('public/fp/cards.json', 'utf8'));
const truth = JSON.parse(readFileSync('public/emb/test/truth.json', 'utf8'));
let first = 0, top5 = 0, nameFirst = 0;
for (const t of truth) {
  const { data, info } = await sharp(`public/emb/test/${t.file}`).resize(REF_W, REF_H, { fit: 'fill' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const near = nearest(bin, fingerprint(data, info.width, info.height), 5, 0.1);
  const hit = (i) => cards[i][1] === t.set && cards[i][2] === t.number && cards[i][0] === t.name;
  if (hit(near[0].index)) first++;
  if (near.some((n) => hit(n.index))) top5++;
  if (cards[near[0].index][0] === t.name) nameFirst++;
}
const pct = (n) => `${Math.round((n / truth.length) * 100)}%`;
const line = `- today's fingerprints: right artwork first ${pct(first)}, in top 5 ${pct(top5)}, right card name first ${pct(nameFirst)}`;
console.log(line);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, line + '\n');
