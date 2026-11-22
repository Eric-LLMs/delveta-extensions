/* In-plugin web image popup for one word.
 *
 * The frame has no network access, so the host performs the search and returns bounded
 * `data:` URLs through `delveta.images.search`. This module only renders those data URLs;
 * it never assigns a remote URL to an <img> and never injects HTML from the response.
 *
 * Opening a word shows its saved images first and fills the remaining slots with search
 * suggestions. Saving is per image and capped at three: a fourth image replaces a
 * randomly chosen saved one. Try again shows a completely fresh window; those images
 * are not stored unless the user saves one, so closing the popup discards them.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.VocabImagePopup = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var MAX_IMAGES = 3;
  var DATA_URL = /^data:image\/(?:jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/;

  function query(word) {
    var value = word && typeof word === "object" ? word.word : word;
    return String(value == null ? "" : value).trim();
  }

  function images(result) {
    var list = result && Array.isArray(result.images) ? result.images : [];
    var out = [];
    for (var i = 0; i < list.length && out.length < MAX_IMAGES; i += 1) {
      var item = list[i] || {};
      if (typeof item.data_url !== "string" || !DATA_URL.test(item.data_url)) continue;
      var mime = typeof item.mime === "string" ? item.mime : "";
      if (mime && item.data_url.indexOf("data:" + mime + ";") !== 0) continue;
      out.push({
        dataUrl: item.data_url,
        mime: mime,
        sourceUrl: typeof item.source_url === "string" ? item.source_url : "",
      });
    }
    return out;
  }

  function element(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function store() {
    var global = typeof globalThis !== "undefined" ? globalThis : null;
    if (global && global.VocabWordImages) return global.VocabWordImages;
    if (typeof window !== "undefined" && window.VocabWordImages) {
      return window.VocabWordImages;
    }
    return null;
  }

  function itemOf(entry) {
    return {
      dataUrl: entry.item.dataUrl,
      mime: entry.item.mime,
      sourceUrl: entry.item.sourceUrl,
      offset: entry.offset,
    };
  }

  function close(dialog) {
    if (typeof dialog.close === "function") {
      try { dialog.close(); return; } catch (err) { /* fall through */ }
    }
    dialog.remove();
  }

  function errorText(err) {
    if (err && err.unavailable) return "Image search is unavailable.";
    var code = err && err.code;
    if (code === "HTTP_403") return "Image search is not permitted for this extension.";
    if (code === "BRIDGE_TIMEOUT") return "Image search timed out.";
    if (code === "INVALID_QUERY") return "That word cannot be searched.";
    return "Could not load images.";
  }

  function buildDialog(word, options) {
    var dialog = element("dialog", "image-dialog");
    dialog.setAttribute("aria-labelledby", "image-dialog-title");

    var head = element("div", "image-dialog-head");
    var titleBlock = element("div");
    var title = element("h2", null, "Images for “" + word + "”");
    title.id = "image-dialog-title";
    titleBlock.appendChild(title);
    titleBlock.appendChild(element("p", "muted small", "Web image results"));
    var closeButton = element("button", "image-dialog-close", "×");
    closeButton.type = "button";
    closeButton.setAttribute("aria-label", "Close");
    closeButton.addEventListener("click", function () { close(dialog); });
    head.appendChild(titleBlock);
    head.appendChild(closeButton);

    var status = element("p", "image-dialog-status", "Searching for images…");
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");

    var grid = element("div", "image-dialog-grid");
    grid.hidden = true;

    var actions = element("div", "image-dialog-actions");
    var retry = element("button", "ghost", "Try again");
    retry.type = "button";
    retry.hidden = true;
    var browser = element("button", "ghost", "Open in browser");
    browser.type = "button";
    browser.hidden = typeof options.openExternal !== "function";
    actions.appendChild(retry);
    actions.appendChild(browser);

    dialog.appendChild(head);
    dialog.appendChild(status);
    dialog.appendChild(grid);
    dialog.appendChild(actions);

    dialog.addEventListener("close", function () { dialog.remove(); });
    dialog.addEventListener("click", function (event) {
      if (event.target === dialog) close(dialog);
    });

    var api = store();
    var cards = [];              // [{index, item, entry, button}]
    var savedEntries = [];       // authoritative saved rows for this word
    var mode = "local";          // "local" (saved + fillers) or "fresh" (Try again)
    var searchOffset = 0;        // offset for the next host search window
    var busy = false;

    function notify(text) {
      if (typeof options.notify === "function") options.notify(text);
    }

    function showStatus(text) {
      status.hidden = false;
      status.textContent = text;
    }

    function hideStatus() {
      status.hidden = true;
    }

    function updateCard(card) {
      card.button.textContent = card.entry ? "Saved" : "Save";
      card.button.disabled = busy;
      card.button.classList.toggle("is-saved", !!card.entry);
      card.button.setAttribute("aria-pressed", card.entry ? "true" : "false");
      card.button.title = card.entry
        ? "Remove this image from local storage"
        : "Keep this image locally";
    }

    function refreshStatus() {
      if (mode === "fresh") {
        hideStatus();
        return;
      }
      if (!cards.length) return;
      var savedShown = cards.filter(function (card) { return !!card.entry; }).length;
      if (savedShown === cards.length) showStatus("Saved locally");
      else if (savedShown > 0) showStatus(savedShown + " of " + cards.length + " images saved");
      else hideStatus();
    }

    function buildCard(spec, index) {
      var card = {
        index: index,
        item: spec.item,
        entry: spec.entry || null,
        button: null,
      };
      var figure = element("figure", "image-dialog-card");
      var img = element("img");
      img.src = card.item.dataUrl;
      img.alt = "Image " + (index + 1) + " for " + word;
      img.loading = "lazy";
      img.referrerPolicy = "no-referrer";
      var caption = element("figcaption", "image-dialog-caption");
      caption.appendChild(element("span", "image-dialog-caption-text", "Image " + (index + 1)));
      var button = element("button", "ghost image-dialog-save", "Save");
      button.type = "button";
      button.addEventListener("click", function () { toggle(card); });
      card.button = button;
      caption.appendChild(button);
      figure.appendChild(img);
      figure.appendChild(caption);
      updateCard(card);
      return { card: card, figure: figure };
    }

    function render(specs, nextMode) {
      mode = nextMode;
      cards = [];
      grid.textContent = "";
      specs.slice(0, MAX_IMAGES).forEach(function (spec, index) {
        var built = buildCard(spec, index);
        cards.push(built.card);
        grid.appendChild(built.figure);
      });
      grid.hidden = !cards.length;
      if (cards.length) refreshStatus();
    }

    async function loadSaved() {
      if (!api) return savedEntries;
      try {
        savedEntries = (await api.load(word)).entries;
      } catch (err) {
        // Keep the last known set; a transient read failure must not look like a wipe.
      }
      return savedEntries;
    }

    async function searchWindow(exclude, want) {
      var bridge = window.delveta && window.delveta.images;
      if (!bridge || typeof bridge.search !== "function") {
        var missing = new Error("Image search is unavailable.");
        missing.unavailable = true;
        throw missing;
      }
      var ceiling = (api ? api.MAX_OFFSET : 200) + 1;
      var out = [];
      for (var round = 0; round < 3 && out.length < want; round += 1) {
        var offset = searchOffset;
        var result = await bridge.search(word, { count: MAX_IMAGES, offset: offset });
        searchOffset = (offset + MAX_IMAGES) % ceiling;
        var items = images(result);
        if (!items.length) break;
        items.forEach(function (item) {
          if (out.length >= want) return;
          if (exclude.has(item.dataUrl)) return;
          for (var i = 0; i < out.length; i += 1) {
            if (out[i].dataUrl === item.dataUrl) return;
          }
          item.offset = offset;
          out.push(item);
        });
      }
      return out;
    }

    async function toggle(card) {
      if (busy) return;
      if (!api) {
        notify("Storage is unavailable.");
        return;
      }
      busy = true;
      cards.forEach(updateCard);
      try {
        if (card.entry) {
          await api.removeOne(card.entry);
          card.entry = null;
          await loadSaved();
          notify("Image removed from local storage.");
        } else {
          var result = await api.saveCapped(word, card.index, card.item, {
            offset: card.item.offset,
          });
          if (result.tooLarge) {
            notify("That image is too large to save locally.");
            return;
          }
          card.entry = result.entry;
          if (result.evicted && result.evicted.length) {
            var evictedKeys = result.evicted.map(function (victim) { return victim.key; });
            cards.forEach(function (other) {
              if (other.entry && evictedKeys.indexOf(other.entry.key) >= 0) other.entry = null;
            });
          }
          await loadSaved();
          if (result.duplicate) notify("This image is already saved.");
          else if (result.evicted && result.evicted.length) {
            notify("Image saved; an older saved image was replaced.");
          } else {
            notify("Image saved locally.");
          }
        }
        refreshStatus();
      } catch (err) {
        notify(card.entry ? "Could not remove that image." : "Could not save that image.");
      } finally {
        busy = false;
        cards.forEach(updateCard);
      }
    }

    async function run(forceSearch) {
      if (busy) return;
      busy = true;
      retry.disabled = true;
      cards.forEach(updateCard);
      showStatus(forceSearch ? "Searching for images…" : "Loading images…");

      try {
        if (!forceSearch) {
          await loadSaved();
          var shown = savedEntries.slice(0, MAX_IMAGES);
          searchOffset = api ? api.nextOffset(savedEntries) : 0;
          var fillers = [];
          if (shown.length < MAX_IMAGES) {
            var excludeSaved = new Set();
            savedEntries.forEach(function (entry) {
              excludeSaved.add(entry.item.dataUrl);
            });
            try {
              fillers = await searchWindow(excludeSaved, MAX_IMAGES - shown.length);
            } catch (err) {
              // Suggestions are optional when saved images already cover the word.
              if (!shown.length) throw err;
            }
          }
          if (shown.length || fillers.length) {
            var specs = shown.map(function (entry) {
              return { item: itemOf(entry), entry: entry };
            }).concat(fillers.map(function (item) {
              return { item: item, entry: null };
            }));
            render(specs, "local");
            retry.hidden = false;
            return;
          }
          showStatus("No images found.");
          retry.hidden = false;
          return;
        }

        // Try again is a completely fresh window: never reuse a saved image or one
        // already on screen. Nothing here is stored unless the user saves it.
        var excludeFresh = new Set();
        savedEntries.forEach(function (entry) {
          excludeFresh.add(entry.item.dataUrl);
        });
        cards.forEach(function (card) {
          excludeFresh.add(card.item.dataUrl);
        });
        var previousCards = cards;
        var previousMode = mode;
        try {
          var fresh = await searchWindow(excludeFresh, MAX_IMAGES);
          if (!fresh.length) {
            if (previousCards.length) {
              cards = previousCards;
              mode = previousMode;
              cards.forEach(updateCard);
            }
            showStatus("No new images found.");
            retry.hidden = false;
            return;
          }
          render(fresh.map(function (item) {
            return { item: item, entry: null };
          }), "fresh");
          retry.hidden = false;
        } catch (err) {
          if (previousCards.length) {
            cards = previousCards;
            mode = previousMode;
            cards.forEach(updateCard);
          }
          showStatus(errorText(err));
          retry.hidden = false;
        }
      } catch (err) {
        showStatus(errorText(err));
        retry.hidden = false;
      } finally {
        busy = false;
        if (dialog.isConnected) {
          retry.disabled = false;
          cards.forEach(updateCard);
        }
      }
    }

    retry.addEventListener("click", function () { run(true); });
    browser.addEventListener("click", function () {
      if (typeof options.openExternal === "function") options.openExternal(word);
    });
    dialog._run = function () { return run(false); };
    return dialog;
  }

  function open(word, options) {
    var opts = options || {};
    var text = query(word);
    if (!text) {
      if (typeof opts.notify === "function") opts.notify("No word to search.");
      return Promise.resolve(null);
    }
    if (typeof document === "undefined") return Promise.resolve(null);
    var dialog = buildDialog(text, opts);
    document.body.appendChild(dialog);
    if (typeof dialog.showModal === "function") {
      try { dialog.showModal(); } catch (err) { dialog.setAttribute("open", ""); }
    } else {
      dialog.setAttribute("open", "");
    }
    dialog._run();
    return Promise.resolve(dialog);
  }

  return { MAX_IMAGES: MAX_IMAGES, query: query, images: images, open: open };
});
