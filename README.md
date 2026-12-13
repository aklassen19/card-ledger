# Card Ledger

A phone web app for Magic: The Gathering. Point your iPhone camera at a card. It reads the card's name and the set code and number in the small print, finds that exact printing on [Scryfall](https://scryfall.com), and shows its picture and prices. Cards are saved on the phone.

## What it does

- **Scan:** tap Scan for one card, or turn on **Auto** and slide cards under the camera one after another. Each recognized card is added with a beep and a flash.
- **Search:** type a card's name if a scan can't read it (very old cards, foreign or damaged cards).
- **Collection:** everything you own. Each copy sits in one place:
  - **Binder:** where scanned cards go by default.
  - **Decks:** make a deck, move cards into it (and back out), and set its commander. A deck shows its commander, color identity, a count out of 100, and its cards grouped by type.
  - **Trade / Sell:** cards you're willing to part with.
- **Prices:** TCGplayer (USD) and Cardmarket (EUR) prices from Scryfall, updated daily. "Update prices" refreshes a list.
- **Export:** any list, or everything, as CSV or Excel (.xlsx).

## How it works

| Part | What it uses |
| --- | --- |
| App | A plain web app (HTML, CSS, JavaScript) built with Vite. It can be added to the iPhone home screen. |
| Reading the card | [Tesseract.js](https://github.com/naptha/tesseract.js) runs text recognition on the phone. Its files are served by the app itself. |
| Card data and prices | The free [Scryfall API](https://scryfall.com/docs/api). No account or key. |
| Storage | IndexedDB in the browser, on the phone. Export now and then as a backup. |

The code is in `src/`:
- `main.js` holds the screens.
- `ocr.js` handles the camera crops and text reading.
- `parse.js` turns the text it reads into a name, set and number.
- `scryfall.js` does the card lookups and prices.
- `db.js` is the on-phone database.
- `export.js` writes the CSV and Excel files.

## Running it on a computer

You need [Node.js](https://nodejs.org) 22 or newer.

```
npm install
npm run dev      # starts it at http://localhost:5173
npm test         # checks the card-text parsing
npm run build    # makes the finished site in dist/
```

The camera only works on a secure (https) address, or on localhost, so to use it on a phone the site has to be hosted. `.github/workflows/deploy.yml` publishes it to GitHub Pages on every push to `main`.

Card data and images © Wizards of the Coast, provided by Scryfall. This app is not affiliated with either.
