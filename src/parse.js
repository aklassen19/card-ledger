// Turns raw text read from a card photo into a card name, set code and collector number.

const LANGS = 'EN|ES|FR|DE|IT|PT|JP|JA|KO|RU|CS|CT|PH|ZHS|ZHT';

/** Clean the text read from the card's title bar into a likely card name. */
export function cleanName(raw) {
  if (!raw) return '';
  const lines = raw.split('\n').map((l) => l.trim()).filter((l) => /[A-Za-z]{2}/.test(l));
  if (!lines.length) return '';
  // The longest line with letters is almost always the name.
  let line = lines.sort((a, b) => letters(b) - letters(a))[0];
  line = line
    .replace(/[‘’`´]/g, "'")
    .replace(/[^A-Za-z',\- ]+/g, ' ') // drop mana symbols, digits and noise
    .replace(/\s+/g, ' ')
    .trim();
  // Drop stray one- or two-letter fragments at either end (often bits of mana symbols or the frame).
  const words = line.split(' ');
  while (words.length > 1 && words[words.length - 1].length <= 2 && !/^(of|to|a|an|in|on)$/i.test(words[words.length - 1])) words.pop();
  while (words.length > 1 && words[0].length <= 1 && !/^a$/i.test(words[0])) words.shift();
  return words.join(' ').trim();
}

function letters(s) {
  return (s.match(/[A-Za-z]/g) || []).length;
}

/**
 * Read the small print at the bottom left of the card.
 * Newer cards: "R 0123" over "MKM • EN"; older cards: "123/271 R" over "M20 • EN".
 */
export function parseCollectorInfo(raw) {
  // numberSure: read as "123/271" or as a padded "0123", so not just a stray digit or a cut-off piece of one.
  const result = { set: null, number: null, numberSure: false };
  if (!raw) return result;
  const text = raw.toUpperCase().replace(/[|]/g, 'I');

  const setMatch = text.match(new RegExp(`\\b([A-Z0-9]{3,5})\\b[^A-Z0-9\\n]{0,4}(?:${LANGS})\\b`));
  if (setMatch && /[A-Z]/.test(setMatch[1])) result.set = fixSetCode(setMatch[1]);
  // The set code run into the language code, as in "MH1EN" or "RNAEN".
  if (!result.set) {
    const glued = text.match(new RegExp(`(?:^|[^A-Z0-9])([A-Z0-9]{3})(?:${LANGS})\\b`));
    if (glued && /[A-Z]/.test(glued[1])) result.set = fixSetCode(glued[1]);
  }

  // Prefer "123/271" style; otherwise the first 1-4 digit number on a line that is not the set line.
  const slash = text.match(/(?:^|[^0-9])(\d{1,4})\s*\/\s*\d{1,4}(?!\d)/);
  if (slash) {
    result.number = String(parseInt(slash[1], 10));
    result.numberSure = true;
  } else {
    for (const line of text.split('\n')) {
      if (result.set && line.includes(result.set)) continue;
      const m = line.match(/(?:^|[^0-9])(\d{1,4})(?!\d)/);
      if (m) {
        result.number = String(parseInt(m[1], 10));
        result.numberSure = m[1].length >= 3;
        break;
      }
    }
  }
  return result;
}

// A zero read in place of the letter O, as in "0TJ" for OTJ.
function fixSetCode(code) {
  return code.replace(/^0(?=[A-Z]{2}$)/, 'O');
}

/** Similarity between two names, from 0 (different) to 1 (same), ignoring case and punctuation. */
export function nameSimilarity(a, b) {
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return 0;
  // Double-faced cards: compare against the front face name too.
  const yFront = norm(String(b).split('//')[0]);
  return Math.max(ratio(x, y), ratio(x, yFront));
}

function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z]/g, '');
}

function ratio(a, b) {
  const d = levenshtein(a, b);
  return 1 - d / Math.max(a.length, b.length);
}

function levenshtein(a, b) {
  const prev = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}
