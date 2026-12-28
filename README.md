# PlexList

[![test](https://github.com/afxjzs/plexlist/actions/workflows/test.yml/badge.svg)](https://github.com/afxjzs/plexlist/actions/workflows/test.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A Chrome extension that turns an IMDb or Letterboxd list into a playlist on your
own Plex server, in the order the list shows.

<p align="center">
  <img src="docs/panel.png" alt="The PlexList panel open on a Letterboxd list, showing how many titles were found on the selected Plex server and which will be skipped" width="520">
</p>

Open a supported page, click **Save to Plex**, approve access once, pick a
server, and create the playlist. Nothing leaves your machine except requests to
plex.tv and your own server — there is no backend.

## Supported pages

| Site | Pages | Verified against |
|---|---|---|
| IMDb | `/chart/<name>/` | `imdb.com/chart/top/` — 250 titles |
| IMDb | `/list/ls…/` | `imdb.com/list/ls068082370/` — 250 titles |
| IMDb | `/list/ls…/` (TV episodes) | `imdb.com/list/ls033973384/` — 137 episodes |
| Letterboxd | `/…/list/…/` | `letterboxd.com/arinbicer/list/mcu/` — 60 films |
| Letterboxd | `/…/list/…/` (paginated) | `letterboxd.com/official/list/letterboxds-top-500-films/` — 500 films across 5 pages |

## Install

Once it is in the Chrome Web Store, install it from there. Until then — or if
you want to run your own copy — load it unpacked.

### Running it in developer mode

You need Chrome (or any Chromium browser: Edge, Brave, Arc), a Plex account, and
a Plex Media Server. There is no build step: the extension is plain JavaScript
and loads straight from the source tree.

1. Get the code.

   ```bash
   git clone https://github.com/afxjzs/plexlist.git
   ```

2. Open `chrome://extensions` and turn on **Developer mode** (top right).

3. Click **Load unpacked** and select the `plexlist` folder — the one containing
   `manifest.json`, not `src/`.

4. Open a supported page, for example
   [imdb.com/chart/top](https://www.imdb.com/chart/top/). A **Save to Plex**
   button appears at the bottom right.

5. Click it, then **Sign in with Plex**. A Plex tab opens for you to approve
   access; it closes itself once you do. Pick a server, name the playlist,
   create it.

Your Plex token is stored in `chrome.storage.local` on your machine. **Sign
out** in the panel deletes it along with the cached library index.

### After changing the code

Content scripts and the service worker are cached, so a plain page refresh is
not enough:

1. `chrome://extensions` → the **reload** icon on the PlexList card.
2. Reload the IMDb or Letterboxd tab.

### Debugging

The panel reports its own errors, but anything deeper happens in the service
worker. On the PlexList card, click **service worker** to open its DevTools
console — every Plex request failure surfaces there with the status and the path
that produced it.

To inspect what is stored, run this in that console:

```js
chrome.storage.local.get(console.log)
```

You should see `plex_token`, `plex_client_id`, and `plex_index_cache`.

### If something does not work

| Symptom | Cause |
|---|---|
| No **Save to Plex** button | Not a supported page. It only appears on IMDb `/chart/` and `/list/ls…` pages and Letterboxd lists. |
| Panel sits on "Waiting for you to approve…" | The Plex tab was not approved, or was closed first. It gives up after five minutes. |
| "could not reach *server*" | The server is off, or on a different network. Check it responds at `app.plex.tv` first. |
| "None of these titles are on *server*" | The library genuinely has none of them — the panel names what it skipped. |
| Changes not taking effect | The extension was not reloaded. See above. |

### Permissions

Four origins, all granted at install, and nothing else:

| Origin | Why |
|---|---|
| `https://plex.tv/*` | Sign in and list the servers on your account |
| `https://*.plex.direct/*` | Talk to your Plex server |
| `https://www.imdb.com/*` | Read the list off the page |
| `https://letterboxd.com/*` | Read the list off the page |

There is deliberately no all-sites permission. Plex advertises a `*.plex.direct`
hostname for a server even when it is only on your local network, so that one
origin covers both remote and LAN servers — verified against a server with
Remote Access switched off.

## How it works

```
content script            service worker
──────────────            ──────────────
extract.js   reads the list off the page      plex.js       talks to Plex
content.js   renders the dialog               background.js orchestrates, owns the token
```

The content script never sees your Plex token, and the service worker never
touches IMDb or Letterboxd.

Four decisions worth knowing:

**Reading the page rather than fetching it.** IMDb blocks automated fetches:
`curl` gets HTTP 202 with an empty body and headless Chromium gets 403 with a
49-byte document (both measured 2026-08-20). A content script in your own
logged-in browser reads a page that is already rendered, so there is nothing to
work around.

**Reading only what the list needs.** IMDb names the series each episode belongs
to, so a list of episodes reads those shows and nothing else: no movie libraries,
no other shows' episodes. Library listings are read 1,000 items at a time, because
Chrome kills an extension worker whose request goes 30 seconds without a response.

**Matching on ids, not titles.** Plex returns external ids along with a library
listing (`?includeGuids=1`), so an IMDb id is an exact lookup. Titles are
not: measured against a real library, number-matching scored 50/50 where exact
title matching scored 47/50, and the misses were apostrophes and part numbering,
not near-misses. Title matching quietly drops items, which is the worst failure
mode because the playlist still looks fine.

Letterboxd list pages carry no ids at all, so films are first matched on title +
year, and anything that misses or comes back ambiguous has its real TMDB/IMDb id
read off its film page and is matched again properly. The panel reports how many
were matched by title rather than by id so you know what to spot-check.

**Saying what will actually land, before it lands.** The panel shows how many of
the list's titles are on the chosen server and names the ones that will be
skipped. Anything ambiguous is skipped rather than guessed, and after creating,
the playlist is read back and its length and order compared against what was
sent.

## Privacy

No backend, no account, no analytics. Your Plex token is stored with
`chrome.storage.local` on your machine and sent only to Plex, as a header rather
than in a URL. The only hosts ever contacted are `plex.tv`, your own Plex server,
and the site whose page you already have open. Full detail in
[PRIVACY.md](PRIVACY.md).

## Tests

```bash
npm test                      # matcher unit tests, no network
npm run e2e                   # real extension in Chromium against a fake Plex, about a minute
npm run check:imdb-chart      # live extractor check
npm run check:imdb-list
npm run check:imdb-episodes
npm run check:letterboxd
npm run check:letterboxd-paged
npm run smoke:imdb            # drives the real dialog against a stubbed chrome.*
npm run smoke:letterboxd
```

The live checks drive gstack's `browse` in **headed** mode on purpose — headless
Chromium gets a 403 from IMDb, so a headless run would report a false failure.
They assert item count, strict ordering, id shape, absence of duplicates, and
that IMDb is still being read from `__NEXT_DATA__` rather than the weaker JSON-LD
fallback.

## Packaging for the Chrome Web Store

```bash
icons/build.sh        # regenerate PNGs from icons/icon.svg (needs librsvg)
tools/package.sh      # -> dist/plexlist-<version>.zip
```

The zip contains only `manifest.json`, `src/`, the four icon PNGs and `LICENSE`.
Tests, docs and repo furniture are left out. `package.sh` refuses to build if an
icon is missing or older than the SVG it came from, and if `manifest.json` does
not parse.

```bash
npm run icons          # PNGs from icons/icon.svg (needs librsvg)
npm run shots          # store/screenshot-*.png at 1280x800
tools/promo-tiles.sh   # store/promo-*.png, flattened to 24-bit, no alpha
```

**[`store/listing.md`](store/listing.md) is the source of truth for the listing
itself** — every field of the Developer Dashboard, the graphic asset inventory,
and a checklist for what else has to change when a new source site is added.
Edit it before pasting, or the live listing and the repo drift apart.

## Verified, and not

Verified against live pages and a live Plex server on 2026-08-20:

- Plex library + external ids in one request; order preserved on playlist
  creation; per-server `accessToken` required for shared servers; connection
  racing; read-back after create. (Details in `LEARNINGS.md`.)
- IMDb `__NEXT_DATA__` shapes for both chart and list pages, and that a
  same-origin `fetch` from the page context returns parseable page data.
- Letterboxd list markup, its global `data-list-index`, its `a.next` pagination,
  and `data-tmdb-id` / IMDb link on film pages.

- **The full Plex sign-in handshake**, confirmed end to end on 2026-08-21:
  request a PIN, approve it on app.plex.tv, receive the token, list servers, and
  read a library. Confirmed against more than one server on the account.
- **Reaching a Plex server that has no remote access**, same date. Chrome blocks a
  web page from reaching a private address outright; the extension is not blocked.
  That is the whole reason this is an extension and not a web page — it works for
  people whose Plex is not exposed to the internet.

**Not yet verified:**

1. **IMDb pagination past 250 items.** Every list tested fit on one page, so
   `?page=N` is assumed, not confirmed. The extractor does not trust it: each
   fetched page must produce new titles, and if it does not, reading stops and
   the panel says only the first N could be read rather than silently building a
   short or duplicate-filled playlist.

## Files

```
manifest.json        MV3 manifest
src/extract.js       IMDb + Letterboxd list extraction (content script)
src/content.js       the dialog (content script)
src/plex.js          Plex API client (module, service worker)
src/background.js    orchestration, token ownership (service worker)
test/match-test.mjs  matcher unit tests
test/e2e-episodes.mjs   sign-in to playlist, against a slow fake Plex
test/extract-check.js + run-extract-check.sh   live extractor check
LEARNINGS.md         the Plex and IMDb findings this was built from
```
