# Vocabulary 4K

A vocabulary study workspace for the Delveta host: flashcards with spaced review, two
languages, audio and images, progress tracking across sessions, and Agent tools that can
search the user's cards.

The extension ships with five demo cards so it works immediately after install. Six
course Books are distributed separately as Data Packs and can be imported at runtime.

## Features

- card browsing by course, unit and due state;
- spaced review with grades, intervals, ease and lapse tracking;
- star ratings, favorites with user-created Tags, and per-word Markdown notes;
- a Favorites list grouped by stars or Tags, with combined filters and list playback;
- progress and review history stored per user and per extension;
- audio playback, images and example sentences;
- Agent context: the current card is handed to the Agent for the next turn;
- Agent tools: search words, read one card, read progress, list due reviews;
- six optional Books delivered as Data Packs, de-duplicated by `word_id`.

## Stack

Plain HTML, CSS and ES modules. No bundler, no runtime dependencies, no build step. The
host serves the package inside an isolated `ext://` frame and exposes the Bridge SDK.

| Path | Responsibility |
| --- | --- |
| `index.html` | entry document and view shell |
| `ui/app.js` | application wiring and view routing |
| `ui/store.js` | storage access and progress persistence |
| `ui/word_marks.js` | stars, tags and notes persistence for `word_marks` |
| `ui/word_images.js` | saved web images as files in the user's course folder |
| `ui/image_popup.js` | in-plugin image popup; reads saved files before asking the host |
| `ui/favorites_model.js` | filtering, sorting, grouping and playback order |
| `ui/note_markdown.js` | safe Markdown rendering for word notes |
| `ui/scheduler.js` | spaced-review scheduling |
| `ui/session.js` | review session state |
| `ui/practice.js` | practice flow |
| `ui/media.js` | packaged and Data Pack media resolution |
| `ui/app.css`, `ui/icon.svg` | presentation |
| `data/words.json` | five packaged demo cards |
| `ui/media/` | demo media referenced by those cards |
| `tests/` | scheduler, audio, card, favorites and note tests |
| `tools/convert_course.py` | rebuilds demo data, media and the six Data Packs |

## Data model

The manifest declares one dataset, `words`, with `word_id` as its primary key. The
packaged default is `data/words.json`; imported Data Packs are merged after it, and the
first row for a `word_id` wins.

Storage collections:

- `progress` — one scheduling row per `word_id` and dataset;
- `review_log` — one row per graded review;
- `progress_summary` — per-dataset aggregates;
- `word_marks` — one row per rated, tagged or annotated word: stars (0–5), tags and a
  Markdown note. A word is a favorite while it has at least one star;
- saved images are files in the user's course folder, next to the packaged media:
  `media/<unit>/saved-<word>-<word hash>-<image hash>.<ext>`. The card and the popup
  read them from the same local address as the textbook illustration, so no account
  round trip is involved. A word keeps at most three; saving a fourth replaces a
  random older one. The popup shows saved images first and asks the host only to fill
  the remaining slots; Try again shows a fresh set that is discarded unless saved.
  Whenever the word has saved files, the card draws them itself: the packaged
  illustration and the saved pictures fill a 2x2 board whose rows stay as tall as
  the single illustration, and the card front scrolls so the rating, example and
  actions stay reachable. The Images visibility setting is kept for compatibility
  but no longer gates the board; a word with no saved files keeps the single
  illustration and the compact, non-scrolling card. The popover opens from the small gear in the header
  and also holds the Word, Example and Chinese settings.

  Saving needs a local course folder. The `word_images` collection stays declared so
  the first open of a word can move rows written by earlier versions into the folder;
  every migrated row is deleted from the account afterwards.

Progress and word marks are keyed by `dataset_id` plus word id. Re-importing or deleting
a Data Pack does not delete review history or marks; importing the same `dataset_id`
relinks both. A word’s tags and note are kept when its stars are cleared.

## Permissions

`storage.read`, `storage.write`, `agent.invoke`, `datapacks.read`, `datapacks.write`,
`external_links`, `images.search`, `local_data.read`, `local_data.write`.

Installing grants nothing; the user grants these and enables the extension.

## Commands

Run from the project directory:

```bash
node --test tests/scheduler.test.mjs
```

Rebuild the demo data, media and all six course Data Packs from the read-only source
archive:

```bash
python tools/convert_course.py --source "path/to/course.zip"
```

From the repository root, validate and package this project only:

```bash
python scripts/validate_extension.py --project vocab4k-ai
python scripts/package_extension.py --project vocab4k-ai
```

Output:

```text
dist/vocab4k-ai/vocab4k-ai-1.6.0.zip
dist/vocab4k-ai/packs/vocab4k-book-1.zip … vocab4k-book-6.zip
```

Validate a pack:

```bash
python scripts/validate_datapack.py dist/vocab4k-ai/packs/vocab4k-book-1.zip \
  --primary-key word_id
```

## Install

1. Import `dist/vocab4k-ai/vocab4k-ai-<version>.zip` from **More → Extensions**.
   The card shows **Needs approval**. Importing alone installs the package; it does not
   activate it and it will not appear under **Agents**.
2. Click **Grant permissions** and approve every permission in the manifest.
3. Click **Enable**. The badge changes to **Enabled**.
4. Click **Open** (or open it from **Agents → Extensions**).
5. Import the Book Data Packs from the extension's pack manager.

Only enabled extensions are openable and listed in Agents. The install package includes
five demo cards; the six Books arrive through Data Packs.

## Compatibility

- Tier 1, `host_api_version` `1.0`;
- requires the host's Data Pack support (`datapacks.read` / `datapacks.write`);
- desktop `ext://` origin; the web host can serve assets but not the extension frame.

Project-specific reports are under `docs/` in this directory.
