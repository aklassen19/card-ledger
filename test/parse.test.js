// Checks that the text read off a card turns into the right name, set and number.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanName, parseCollectorInfo, nameSimilarity } from '../src/parse.js';

test('card names are cleaned of mana symbols and noise', () => {
  assert.equal(cleanName('[  Lightning Bolt\n'), 'Lightning Bolt');
  assert.equal(cleanName('(Sol Ring\n'), 'Sol Ring');
  assert.equal(cleanName('Sheoldred, the Apocalypse 2BB'), 'Sheoldred, the Apocalypse');
  assert.equal(cleanName("\nr Jace's Defeat 1U ,\n"), "Jace's Defeat");
});

test('set code and collector number, old and new card layouts', () => {
  assert.deepEqual(parseCollectorInfo('146/249C\nM10+EN Christopher Moeller\n'), { set: 'M10', number: '146', numberSure: true });
  assert.deepEqual(parseCollectorInfo('R 0123\nMKM • EN  Artist Name'), { set: 'MKM', number: '123', numberSure: true });
  assert.deepEqual(parseCollectorInfo('R 0410\nCMM«+ EN Mike Bierek\n'), { set: 'CMM', number: '410', numberSure: true });
  assert.deepEqual(parseCollectorInfo('C 0045\n2XM - EN'), { set: '2XM', number: '45', numberSure: true });
  // A lone digit (often a cut-off piece of a longer number) isn't trusted on its own.
  assert.deepEqual(parseCollectorInfo('R 5\nMH3 • EN'), { set: 'MH3', number: '5', numberSure: false });
  assert.deepEqual(parseCollectorInfo(''), { set: null, number: null, numberSure: false });
});

test('name similarity ignores punctuation and matches double-faced fronts', () => {
  assert.equal(nameSimilarity('Sheoldred the Apocalypse', 'Sheoldred, the Apocalypse'), 1);
  assert.equal(nameSimilarity('Delver of Secrets', 'Delver of Secrets // Insectile Aberration'), 1);
  assert.ok(nameSimilarity('Lightning Bolt', 'Sol Ring') < 0.5);
});
