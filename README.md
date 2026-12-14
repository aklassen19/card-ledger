# Card Ledger

A phone web app for Magic: The Gathering. Point the iPhone camera at a card. The app works out which card and printing it is, shows the Scryfall picture and prices, and saves the card to a collection kept on the phone. You can then organize cards into a Binder, Commander decks and a Trade / Sell pile, and export everything to Excel or CSV.

- **Live app:** https://aklassen19.github.io/card-ledger/ (open it in Safari, then Share → Add to Home Screen)
- **Code:** https://github.com/aklassen19/card-ledger (every push to `main` publishes automatically in about 2 minutes)
- **Owner:** AJ. Built with Claude, starting 13 Dec 2026.

This file is the handoff: what exists, how it works, what we learned, and what to do next. Read "Where things stand" and "Next steps" first.

---

## Where things stand (13 Dec 2026)

**Working well**
- Collection features: lists, decks with commanders, moving cards around, card detail screen with prices, Excel/CSV export, scan log, Change set, and search with no autocorrect.
- Art matching is live, built from all ~50,500 unique artworks on Scryfall and refreshed weekly. It fixed most of the "right name, wrong card" problems.
- Auto mode: continuous scanning with a result pill, no back-to-back duplicates, and quick wrong guesses held back or undone.

**Still weak (AJ's feedback)**
- **Picking the exact set/printing** is the biggest remaining problem. Same-art reprints look identical, so the app relies on reading the tiny set code and collector number in the bottom-left corner. Phone-camera text reading is unreliable at that size.
- **Speed:** Auto mode feels slower than AJ wants. One scan takes roughly 1–3 seconds on the iPhone, mostly text reading (Tesseract).
- **Real-photo art matching is weaker than the self-test.** The self-test scores 97% correct, but real phone photos give larger distances (see "Scan log findings").

**Next step:** the AI art recognizer is live (see below). Watch real-scan accuracy and speed through the scan log.

---

## What the app does (user view)

| Screen | What's on it |
|---|---|
| **Scan** | Camera with a card-shaped guide. **Scan** reads one card; **Auto** keeps scanning. After each card a pill at the bottom shows the picture, name, set, number and price. Tap the pill to change the set. A strip shows recent adds. |
| **Collection** | Everything I own (all cards), Binder, Decks (+ New deck), Trade / Sell, Export everything (CSV / Excel), and the Scan log section (snapshots switch, Export scan log, Clear). |
| **List / deck** | Sort, CSV, Excel, Update prices, and a ⋯ menu (rename; for decks, take apart back to Binder or delete). Decks show the commander(s) with picture and colour identity, a count out of 100, and cards grouped by type. |
| **Card** | Scryfall picture, prices (USD/EUR, normal/foil/etched), finish, quantity, where it is (Move to deck…, Back to Binder, Trade / Sell), Set as commander, **Change set**, **Wrong card? Fix it**, Remove. |
| **Search** | Type a name. It uses exactly what you typed (keyboard autocorrect is off); if nothing matches, it shows "Did you mean" suggestions. |

Every card belongs to exactly one place: Binder, one deck, or Trade / Sell. It counts as owned wherever it is.

**Export columns (Excel and CSV):** Location, Name, Commander, Type, Set, Set Code, Collector Number, Rarity, Finish, Quantity, Price USD (each), Total USD, Price EUR (each), Prices As Of, Added, Scryfall ID, Scryfall Link. The CSV has a BOM so Excel opens accents correctly.

---

## How it's built

- **Plain JavaScript + Vite 8**, no framework. Static files only, no server and no accounts.
- **Hosting:** GitHub Pages, deployed by `.github/workflows/deploy.yml`.
- **Data on the phone:** IndexedDB database `card-ledger` (version 2). Nothing leaves the phone except Scryfall lookups. **If AJ deletes the home-screen app or clears Safari data, the collection is lost**, so exporting to Excel now and then is the backup.
- **Card data and prices:** [Scryfall API](https://scryfall.com/docs/api), free, no key. Requests are spaced about 110 ms apart, per Scryfall's rules.
- **Text reading:** Tesseract.js 7 running on the phone, self-hosted in `public/tesseract` (copied by `scripts/copy-ocr.js`).
- **Art recognition:** our own small "fingerprints" of every card artwork, built weekly on GitHub and downloaded by the app (`fp/fp.bin`, about 1.4 MB).

### Files

| File | What it does |
|---|---|
| `index.html` | Page shell, home-screen icons/manifest, nav, plus a small script that reloads once if a CSS/JS file fails to load (fixes the "unstyled page after an update" problem). |
| `vite.config.js` | `base: './'` and **fixed asset file names** (`assets/app.js`, `assets/index.css`), so an old cached page never points at deleted files. |
| `src/main.js` | All screens, the router (`#/scan`, `#/lists`, `#/list/:id`, `#/list/all`, `#/entry/:id`, `#/search`), the scan flow and Auto mode. |
| `src/ocr.js` | Camera helpers and text reading: sharpest-frame capture, card-edge detection, cropping the title and bottom-left text, Tesseract (one worker). |
| `src/artmatch.js` | Loads the fingerprint database and finds the closest artworks to the camera picture. |
| `src/fingerprint.js` | The fingerprint recipe, shared by the app and the weekly build script so both compute it identically. |
| `src/scryfall.js` | Scryfall lookups, identifying a card from what was read, picking among printings, set-code correction, prices. |
| `src/parse.js` | Cleans up read text: card name, set code, collector number, name similarity. |
| `src/db.js` | IndexedDB: lists, entries, scan log. |
| `src/export.js` | CSV and Excel export (write-excel-file). |
| `src/style.css` | Dark theme, pills, sheets, deck layout. |
| `scripts/build-fingerprints.mjs` | Weekly build of the art fingerprints (runs on GitHub, uses `sharp`). |
| `scripts/copy-ocr.js` | Copies Tesseract files into `public/tesseract` before dev/build. |
| `test/parse.test.js` | Unit tests for text parsing (`npm test`). |
| `.github/workflows/deploy.yml` | Test, build fingerprints, build app, publish to Pages. |

### Database (IndexedDB `card-ledger`)
- `lists`: `{id, name, kind: 'binder' | 'deck' | 'trade', commanders: [entryId…] (max 2), createdAt}`. One Binder and one Trade / Sell list are created on first run.
- `entries`: one row per printing + finish per list (index `listId`). Holds Scryfall id, name, set, set name, number, rarity, type line, colour identity, mana value, image URLs, prices, quantity, `addedAt`, `pricesAt`, `scanLogId`. Adding the same printing + finish to the same list raises the quantity.
- `scans`: the scan log, trimmed to the newest 500.

---

## AI art recognizer (live since 14 Dec 2026)

- `src/embed.js` runs a small ready-made image model (MobileNetV3-Large from timm, no training) with ONNX Runtime Web (WebAssembly, one thread). It turns the art box into 256 numbers and compares them with every artwork's numbers (`public/emb/`: `model.onnx` 18 MB, `emb.bin` 13 MB, `cards.json`, `meta.json`).
- Built by `scripts/embeddings/build.py` inside the deploy workflow, cached in `.emb-cache`. PCA to 256 numbers is baked into the model file. The int8-compressed model lost almost all accuracy, so the full model is published.
- `src/artmatch.js` uses the AI recognizer when its files load, and otherwise falls back to the fingerprints. To force the old matcher on a phone, run `localStorage.recognizer = 'fingerprint'`.
- AI distance = (1 − similarity) × 100. Confident means ≤ 40 and at least 3 ahead of the next different card. Auto adds at once when ≤ 36.
- **Results:** on 77 real scans from AJ's logs, 75 were the right card (2 misses, both under 2 points of lead), compared with about 85% for the fingerprints on the same pictures. On synthetic camera copies the model scores 93% right name first. About 0.1 s per card in desktop Chrome; phone speed still needs confirming.
- `.github/workflows/embeddings.yml` (manual) builds a trial with any timm model and pushes the files plus test pictures to the `emb-build` branch for offline scoring. The next step if accuracy needs more is fine-tuning on Scryfall art with photo-style damage (see the research link below).

### Trained recognizer (live since 14 Dec 2026, morning)

- The off-the-shelf model got only about half of AJ's sleeved, hazy photos right. `scripts/embeddings/train.py` (run by `.github/workflows/train.yml`, by hand, free on GitHub CPUs) teaches it on phone-like copies of every artwork (`augment.py`: sleeve border, tilt, off framing, haze, glare, colour cast, foil sheen, blur, JPEG). It uses normalized softmax with a margin, one class per artwork, a 256-number head and no PCA, at an input size of 224×168. It resumes from its checkpoint in the Actions cache.
- First run: 7 passes over 50,539 artworks in about 4.5 hours. Result: `scripts/embeddings/finetuned.pt`, which deploy uses through `EMB_WEIGHTS`. The self-check on phone-like copies scores 86% right name first (the off-the-shelf model got about 63% on the same kind of test).
- On 122 of AJ's logged pictures: hard sleeved cards went from 0 of 9 right to 8 of 9. With confidence set at distance ≤ 55, it accepted 96 and got 95 right (the one miss was probably a wrong label).
- Confidence limits now travel with the art list (`meta.json` → `limits`), so a retrained model brings its own.
- To improve it further, run "Train AI art recognizer" again (it continues training), score the result against the logs, and replace `finetuned.pt`.

## How a scan works

`scanOnce` in `src/main.js`:

1. **Capture.** Take 3 frames and keep the sharpest (variance of the Laplacian).
2. **Find the card.** `findCardRect` looks for the card's edges (strong straight edges with a 63:88 ratio, ±7%), so the card doesn't need to be lined up with the guide. If no edges are found, it uses the guide frame.
3. **Match the art.** Fingerprint the art box and compare against all ~50,500 artworks. It tries the found outline and the guide outline at scales 1, 1.05, 0.95 and 1.1, and keeps the best.
   - **Confident** = distance ≤ 44 *and* at least 4 better than the next different artwork.
4. **If the art is confident:** look up that printing, then list every printing with the same art. If there are several, read the bottom-left small print (set code + number) to choose; otherwise guess the most common printing (cheapest regular one; promos, Secret Lair, 30A, The List, etc. go last). The pill turns gold, "Set guessed. Tap to pick yours."
5. **If the art isn't confident:** read text instead. Small print first: a set + number lookup is trusted only if the number looks complete (e.g. `123/271` or 3+ digits). Then read the title and look up by name (fuzzy, with the set code if read). Then pick **the printing whose art is closest** to the camera picture, not the newest one.
6. **Log the scan** (what was read, what matched, timings, art distances, and snapshots if switched on).

**Auto mode** (checks every 150 ms):
- A scan starts after the view changes noticeably (signature difference > 16) and then holds still. This is how it notices a new card was put down.
- **Sure** = art distance ≤ 38: added at once. **Not sure:** held until two reads in a row agree on the same card.
- If an unsure add is followed within 5 seconds by a sure read of a *different* card in the same view, the unsure one is removed (it was a wrong guess).
- The same printing twice in a row is never added again ("Already added" grey pill).
- A beep confirms each add (iPhone Safari doesn't allow websites to vibrate).
- The camera restarts itself when the phone wakes or the app comes back to the foreground.

### Art fingerprints
- The card is scaled to 146×204. Art box = `{x: .08, y: .11, w: .84, h: .45}` of the card.
- 28 bytes per artwork: 64-bit horizontal difference hash, 64-bit vertical difference hash, and 12 bytes of 2×2 colour (relative to brightness).
- Distance = Hamming distance of the hashes + 0.1 × colour difference.
- Built from Scryfall's `unique_artwork` bulk file (gzipped JSON Lines; the download field is found by searching for "download" in the field names, because Scryfall renamed it). Uses each face's `small` image. Cached by image URL in `.fp-cache` (actions/cache), so weekly runs only download new cards.
- Output: `public/fp/fp.bin`, `public/fp/cards.json` (`[name, set, number]` per artwork) and `public/fp/meta.json`. These are generated, not committed.
- The build ends with a self-check on 500 camera-like distorted samples and reports top-1 accuracy in the GitHub Actions summary. Last result: **97% right first**; median distance 28 when right, 49 when wrong.
- If the fingerprint file fails to load, the app falls back to text reading only.

---

## Scan log findings (AJ's log, 488 scans, iOS 18.7)

- On real photos, art distance was **22–45 when right** and **40–57 when wrong**. They overlap around 40–45, which is why "sure" is set at 38 and anything above waits for a second read.
- **Lone-digit number misreads** (e.g. "5" read for "156") produced wrong direct matches. Fixed: numbers must look complete before they're trusted.
- **Newest-printing guesses** (e.g. 30A) were usually wrong. Fixed: guess the common, cheapest regular printing.
- Wrong first guesses were often way off in colour, and the right card came on the next read. Fixed with the hold-and-confirm logic above.
- Trickster's Elk (green) kept matching white or colourless cards before art matching. Useful as a test card.

To get a new log: Collection → Scan log (snapshots on) → scan → **Export scan log** → send the JSON file. Each entry includes the read text, parsed set/number, art candidates with distances, the final match, any correction AJ made afterwards, and (with snapshots) small pictures of the crops and the matched card.

---

## Problems we hit (so we don't repeat them)

| Problem | Cause | Fix |
|---|---|---|
| Scanner went small / stopped after the phone locked | iOS stops the camera when the phone sleeps | Restart on `visibilitychange`, `pageshow` and track `ended`; use `100dvh` |
| App crashed on iPhone | Two Tesseract workers used too much memory | Exactly one worker, calls queued |
| Page opened unstyled after an update | Phone cached the old page, which pointed to deleted hashed file names | Fixed file names + reload once on a failed asset |
| Auto added the same card twice | Recent strip changed height and moved the guide | Fixed-height strip; never add the same printing twice in a row |
| Auto missed a new card that looked similar | Coarse picture-change trigger | Motion-armed trigger |
| Right name, wrong art | Name lookup chose the newest printing | Choose the printing with the closest art |
| Fingerprint build failed | Scryfall renamed the bulk download field and switched to gzipped JSON Lines | Search for the field; gunzip and read line by line |

---

## Developing

```bash
npm install
npm run dev            # local dev server (copies Tesseract files first)
npm test               # parsing unit tests
npm run build          # production build into dist/
npm run fingerprints   # build art fingerprints locally (downloads ~50k small images; slow)
```

- Camera access needs HTTPS or `localhost`. To test on a phone, use the live site after pushing.
- Without `public/fp/` (it's generated and gitignored), the app runs in text-only mode.
- In dev builds, `window.__debug` exposes `ocr`, `sf`, `cleanName` and `parseCollectorInfo` for poking at things in the console.
- **Deploying:** push to `main`. The Action tests, restores the fingerprint cache, builds fingerprints, builds the app and publishes. A full fingerprint rebuild from an empty cache takes up to ~1 hour; with the cache it takes a few minutes. Manual run: Actions → Deploy to GitHub Pages → Run workflow (optional `fp_limit` to fingerprint only N cards for a quick test).
- **After a deploy**, the phone may keep the old version for up to ~10 minutes (GitHub Pages cache). Close the home-screen app fully and reopen it.
- End-to-end testing so far has used headless Chrome with a fake camera video (Playwright) and a mocked Scryfall. Those scripts weren't committed; consider adding them under `test/e2e/`.

---

## Next steps (ideas, best first)

1. **Better recognizer.** Research is done: [write-up](https://claude.ai/artifact/GQnEs3RLNefJfhVV1Frc6T). It recommends a small image-embedding model running in Safari, first tested without training against AJ's 488 logged scans. Step 1 of it (ready-made model, no training) is built and live; fine-tuning is the next option. Options considered:
   - A small image-embedding model (e.g. MobileNet/CLIP-style, via ONNX Runtime Web or TensorFlow.js) to replace the hand-made fingerprint. It should be much more robust to glare, angle and lighting, and needs testing for size and speed on iPhone.
   - A dedicated set-symbol matcher: crop the set symbol on the type line and match it against Scryfall's set-symbol SVGs. This could fix "right card, wrong set" without reading tiny text.
   - Faster text reading: a lighter OCR model, or reading only the small print once the art is known.
2. **Speed up Auto:** text reading is already skipped when the art is confident and only one printing has that art. Next, move the work to a Web Worker and use smaller frames.
3. **Commit the end-to-end test harness** so changes can be checked automatically.
4. **Backup/sync:** export and import of the whole database (JSON) so a phone reset doesn't lose the collection.
5. **Foil detection** (the finish is currently set by hand on the card screen).

---

## Notes for whoever works on this next

- AJ isn't a developer. Explain changes in plain words, and ask for a scan log when accuracy questions come up.
- Commits go straight to `main` (AJ is fine with that); every push publishes.
- Card data and images © Wizards of the Coast, provided by Scryfall. This is an independent fan tool, not affiliated with Wizards, Scryfall or Delver Lens.
