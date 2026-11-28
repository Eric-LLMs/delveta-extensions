# Changelog

## 1.8.5

- the card draws saved pictures as the 2x2 board whenever the word has saved files; the Images visibility setting no longer hides the board;
- saving or removing a picture in the popup rebuilds the card behind it immediately, so the board appears or disappears without reopening the word.

## 1.8.4

- a word with saved pictures shows them as a 2x2 board: the packaged illustration fills the first cell and up to three saved pictures fill the rest, each row is as tall as the single picture was (250-290 px), and pictures cover their cell;
- the card front scrolls only for that board, so the rating, tags, example and the bottom actions stay reachable;
- a word without saved pictures keeps the single centered illustration and the compact card with no scrollbar.

## 1.8.3

- image search asks two queries and swaps them between the engines on every page load: the card's example sentence (or the quoted word when the card has no example) and a fixed illustration phrase that excludes game and anime artwork;
- a site's "no image available" placeholder is dropped by its file name or result title, and a picture that decodes under 200 px on both sides is dropped as well;

## 1.8.2

- image search asks the engine for a fixed English market with safe search on, and searches the word itself;
- opening a word shows its saved images first and fills the remaining slots from the web; a full row of three saved images needs no search;
- pictures beyond the visible three wait in the page's memory, so Try again replaces all three cards without asking the engines again; each word keeps its own temporary set while the page is open, and closing the page discards it;
- when a word's temporary set runs out the next result page is fetched (an answer with no loadable picture is walked past), and candidates are deduplicated by file name rather than by URL;
- closing the popup removes it from the page, so pictures from an earlier open no longer stay in memory beside the new ones.

## 1.8.1

- opening the workspace draws the first card without re-requesting the same word progress on every repaint, and the mounts, favorites and progress summary are read in parallel;
- the list on screen is the playback queue: changing book, unit, search or a favorites filter re-seats it immediately, and a tick from the previous list can no longer pull the card back;
- saving stars, tags or a note merges against the current server row, so a second window cannot write stale tags back as an empty list;
- image search draws three images at random from the top three results of each provider.


## 1.8.0

- saved images are written into the chosen course folder as `saved-*` files beside
  the packaged media, so they load from the same local address and no longer cost an
  account round trip;
- saving needs the new `local_data.write` permission and a local course folder; the
  desktop writes only bounded raster images and never touches packaged media;
- images saved by earlier versions are moved from the `word_images` collection into
  the folder the first time a word is opened, and the server rows are removed;
- the popup shows saved images as soon as it opens; web suggestions fill the
  remaining slots when the search returns;
- works whether the chosen folder is the course folder itself or a folder that
  contains several course folders.

## 1.6.0

- runs from a package installed on the user's computer: the UI, business logic,
  packaged media and demo dataset are loaded from the local folder;
- web image search is performed on the client, so the query and the returned images
  stay on this machine and the extension no longer calls the API image endpoint;
- favorites, progress and saved images remain in the extension's account storage, so
  they still sync across devices and the package can be replaced without losing data;
- course Data Packs are unchanged: they remain account-owned data and are read through
  the host.

## 1.5.9

- card settings move out of the sidebar into a popover behind a small gear in the
  header: Word, Example, Chinese and Images all live there now;
- the player bar no longer carries the Images control;
- the sidebar keeps Book and Unit above the word list, so the list keeps the column.

## 1.5.8

- the player bar exposes the saved images as an Images setting with Hide and Show:
  Hide keeps only the packaged textbook illustration, Show adds the saved images to
  the card.

## 1.5.7

- the saved-image cells now sit in one row with the packaged image, so every cell uses
  the full illustration height; the cell count follows the number of saved images, and
  a word with none still shows the single packaged illustration.

## 1.5.6

- saved images share the card's illustration area as a two-by-two grid: the packaged
  textbook image keeps the first cell and up to three saved images fill the rest;
- with no saved images the card keeps its single packaged illustration;
- the grid stays inside the existing image area, so showing images does not grow the
  card or push the card actions out of the window.

## 1.5.5

- the player bar has a Show image option: when it is on, the card shows the word's saved
  images directly instead of requiring the popup; words without saved images keep the
  packaged illustration;
- the option is stored with the other card display settings, so it survives a reload;
- the image popup is unchanged: it still searches, fills and saves images.

## 1.5.3

- opening a word now shows its saved images first, up to three, and fills any empty
  slots with search suggestions;
- Try again returns a completely fresh set that excludes the saved images and the
  images already on screen; those results are not stored, so closing the popup discards
  them and the next open starts from the saved images again;
- at most three images are saved per word; saving a fourth replaces a randomly chosen
  saved image;
- saved rows are keyed by the image itself, so the same image is never stored twice and
  two batches cannot overwrite each other.

## 1.5.2

- Save is per image: every result has its own Save/Saved toggle, so good and bad images
  in one batch can be kept independently;
- clicking Saved removes that image from local storage;
- Try again asks the host for the next candidate window, so it returns different images
  instead of repeating the same three;
- the previous saved images are replaced only when the first image from a new window is
  saved; trying again and closing the popup leaves the local images untouched.

## 1.5.1

- the image popup has a Save button; saved images are written to the extension's local
  `word_images` collection and read back without a host search the next time the word
  is opened;
- Try again is the only action that replaces a word's saved set: it fetches fresh
  images and overwrites the local rows for that word;
- images that exceed the host's per-value storage limit are skipped individually, so a
  large result does not block the rest of the set.

## 1.5.0

- the Images button next to Show meaning now opens an in-plugin popup with up to three
  real web images for the word, fetched by the host through the new `images.search`
  permission and rendered from bounded `data:` URLs;
- the popup has a loading state, a Try again action and an Open in browser fallback;
  the extension still has no outbound network or remote-image access;
- the button follows the Hide word setting, since the search term is the word.

## 1.4.1

- a Google Images button next to Show meaning: it opens the word's image search in the
  default browser through the new `external_links` popup permission;
- the button follows the Hide word setting, since the search term is the word;
- if the browser does not take focus, the search link is copied as a fallback. The
  extension still has no outbound network or remote-image access.

## 1.3.1

- a small copy icon next to the word and the English example sentence, on both faces
  of the card; the icon follows the Hide word / Hide example settings.

## 1.3.0

- rate any word from 1 to 5 stars on either face of its card; the first star adds the
  word to Favorites and asks which Tags it belongs to;
- Favorites tab with star and Tag grouping, combined star and Tag filters, three sort
  orders, and continuous playback of the filtered list in the order it is shown;
- per-word Markdown notes, edited on the back of the card and rendered with HTML
  escaped and links limited to http(s) and mailto;
- the new `word_marks` collection stores stars, tags and notes in one row per word,
  keyed by the same identity as progress so existing packs and history are untouched.

## 1.2.4

- the target word is highlighted in accent blue inside the example sentence, including
  the moment it is revealed while word visibility is Hide;
- phonetic transcriptions are shown in dictionary form, wrapped in slashes with a
  phonetic-aware font.

## 1.2.3

- playback speed steps by 0.2× from 0.6× to 2×.

## 1.2.2

- choosing Chinese: Show switches the card to both languages.

## 1.2.1

- the playing word is kept at the top of the list while playback advances.

## 1.2.0

- three independent card settings: word, example sentence and Chinese;
- the learn card fills its pane instead of floating with wide margins;
- playback speed control in the player, remembered between sessions.

## 1.1.5

- revealing the word also unmasks it inside the example sentence.

## 1.1.4

- previous/next while the queue is idle moves the card as well, so the card always
  matches the word the player points at.

## 1.1.3

- make Reveal a saved preference: revealing a masked word or example keeps it revealed
  for every following card until it is hidden again, instead of resetting per card.

## 1.1.2

- keep the card on the word the queue is playing, so the image and the audio stay in
  step without a gap;
- highlight the playing word in the list and scroll the list to keep it in view;
- show the example sentence on the image side; the Word/Example visibility settings
  still hide either one;
- scroll the word list only: the card pane and the page no longer scroll.

## 1.1.0

- ship a lightweight package: interface, review scheduling, five demo cards and their
  media;
- move the six course Books out of the install package into Data Packs;
- track progress, review history and per-dataset summaries in extension Storage;
- expose four Agent tools over the `words`, `progress` and `progress_summary` datasets;
- add `tools/convert_course.py` to rebuild demo data, media and the six Data Packs.
