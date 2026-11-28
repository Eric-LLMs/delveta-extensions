/* In-plugin web image popup for one word.
 *
 * The frame has no network access, so the host performs the search and returns bounded
 * `data:` URLs through `delveta.images.search`. This module only renders those data URLs;
 * it never assigns a remote URL to an <img> and never injects HTML from the response.
 *
 * Opening a word shows its saved images first and fills the remaining slots with search
 * suggestions. A saved image is a file in the user's local data folder, so it appears
 * from the same address as the packaged illustration. Saving is per image and capped at
 * three: a fourth image replaces a randomly chosen saved one. The host searches once
 * per phrase and keeps that candidate pool, so Try again rotates inside it instead of
 * searching again; those images are not stored unless the user saves one, so closing
 * the popup discards them.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.VocabImagePopup = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var MAX_IMAGES = 3;
  var DATA_URL = /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/;

  function query(word) {
    var value = word && typeof word === "object" ? word.word : word;
    return String(value == null ? "" : value).trim();
  }

  // A bare vocabulary word returns whatever else shares the string: "apple" is a laptop
  // brand before it is fruit, and a game character can outrank the concept. One context
  // word keeps the engine on the meaning; the dialog title still shows the plain word.
  var SEARCH_CONTEXT = " illustration";

  function searchPhrase(word) {
    var text = query(word);
    return text ? text + SEARCH_CONTEXT : text;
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
    if (typeof window !== "undefined" && window.VocabWordImages) return window.VocabWordImages;
    return null;
  }

  function digestOf(dataUrl) {
    var api = store();
    if (api && typeof api.digest === "function") return api.digest(dataUrl);
    var value = 2166136261;
    for (var i = 0; i < dataUrl.length; i += 1) {
      value ^= dataUrl.charCodeAt(i);
      value = Math.imul(value, 16777619);
    }
    return (value >>> 0).toString(16).padStart(8, "0");
  }

  function sourceOf(item) {
    return item.src || item.dataUrl || "";
  }

  function close(dialog) {
    if (typeof dialog.close === "function") {
      try { dialog.close(); return; } catch (err) { /* fall through */ }
    }
    dialog.remove();
  }

  function errorText(err) {
    if (err && err.code === "LOCAL_ONLY") {
      return "Choose a local data folder to save images on this computer.";
    }
    if (err && err.code === "PERMISSION_DENIED") {
      return "This extension is not allowed to write to the local folder.";
    }
    if (err && err.unavailable) return "Image search is unavailable.";
    var code = err && err.code;
    if (code === "HTTP_403") return "Image search is not permitted for this extension.";
    if (code === "BRIDGE_TIMEOUT") return "Image search timed out.";
    if (code === "INVALID_QUERY") return "That word cannot be searched.";
    return "Could not load images.";
  }

  function buildDialog(word, options) {
    var text = query(word);
    var phrase = searchPhrase(word);
    var dialog = element("dialog", "image-dialog");
    dialog.setAttribute("aria-labelledby", "image-dialog-title");

    var head = element("div", "image-dialog-head");
    var titleBlock = element("div");
    var title = element("h2", null, "Images for “" + text + "”");
    title.id = "image-dialog-title";
    titleBlock.appendChild(title);
    titleBlock.appendChild(element("p", "muted small", "Saved images and web results"));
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
    var savedEntries = [];       // authoritative saved files for this word
    var mode = "local";          // "local" (saved + fillers) or "fresh" (Try again)
    var busy = false;
    var runToken = 0;            // a newer run (or Try again) invalidates older work

    function notify(msg) {
      if (typeof options.notify === "function") options.notify(msg);
    }

    function showStatus(msg) {
      status.hidden = false;
      status.textContent = msg;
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
        ? "Remove this image from the local folder"
        : "Keep this image in the local folder";
    }

    function refreshStatus() {
      if (mode === "fresh") {
        hideStatus();
        return;
      }
      if (!cards.length) return;
      var savedShown = cards.filter(function (card) { return !!card.entry; }).length;
      if (savedShown === cards.length) showStatus("Saved in the local folder");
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
      img.src = sourceOf(card.item);
      img.alt = "Image " + (index + 1) + " for " + text;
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
        savedEntries = (await api.load(word, { migrate: true })).entries;
      } catch (err) {
        // Keep the last known set; a transient read failure must not look like a wipe.
      }
      return savedEntries;
    }

    function savedHashes() {
      var out = new Set();
      savedEntries.forEach(function (entry) {
        if (entry.hash) out.add(entry.hash);
      });
      return out;
    }

    // The host searches a phrase once and keeps that candidate pool; later calls rotate
    // inside it without going back to the engines. Only saved files are excluded here,
    // because they live in the local folder rather than in the pool. A second call tops
    // up the grid when dead links or that exclusion left the first one short.
    async function searchWindow(want) {
      var bridge = window.delveta && window.delveta.images;
      if (!bridge || typeof bridge.search !== "function") {
        var missing = new Error("Image search is unavailable.");
        missing.unavailable = true;
        throw missing;
      }
      var exclude = savedHashes();
      var out = [];
      for (var round = 0; round < 2 && out.length < want; round += 1) {
        var result = await bridge.search(phrase, { count: want - out.length });
        var items = images(result);
        if (!items.length) break;
        items.forEach(function (item) {
          if (out.length >= want) return;
          var hash = digestOf(item.dataUrl);
          if (exclude.has(hash)) return;
          for (var i = 0; i < out.length; i += 1) {
            if (digestOf(out[i].dataUrl) === hash) return;
          }
          item.hash = hash;
          out.push(item);
        });
      }
      return out;
    }

    async function toggle(card) {
      if (busy) return;
      if (!api) {
        notify("Saved images are unavailable.");
        return;
      }
      busy = true;
      cards.forEach(updateCard);
      try {
        if (card.entry) {
          await api.removeOne(card.entry);
          card.entry = null;
          await loadSaved();
          notify("Image removed from the local folder.");
        } else {
          var result = await api.saveCapped(word, card.index, card.item);
          if (result.tooLarge) {
            notify("That image is too large to save.");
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
            notify("Image saved next to the course images.");
          }
        }
        refreshStatus();
      } catch (err) {
        if (card.entry) notify("Could not remove that image.");
        else notify(errorText(err));
      } finally {
        busy = false;
        cards.forEach(updateCard);
      }
    }

    // Suggestion slots for a word that already has saved files. Failures are
    // silent: the saved files stay usable with no web results.
    async function fillSuggestions(shown, token) {
      var fillers;
      try {
        fillers = await searchWindow(MAX_IMAGES - shown.length);
      } catch (err) {
        return;
      }
      if (token !== runToken) return; // a newer run owns the grid now
      var room = MAX_IMAGES - cards.length;
      fillers.slice(0, Math.max(0, room)).forEach(function (item) {
        var built = buildCard({ item: item, entry: null }, cards.length);
        cards.push(built.card);
        grid.appendChild(built.figure);
      });
      if (cards.length) {
        grid.hidden = false;
        refreshStatus();
      }
    }

    async function run(forceSearch) {
      if (busy) return;
      busy = true;
      var token = ++runToken;
      retry.disabled = true;
      cards.forEach(updateCard);
      showStatus(forceSearch ? "Searching for images…" : "Loading images…");

      try {
        if (!forceSearch) {
          await loadSaved();
          if (token !== runToken) return;
          var shown = savedEntries.slice(0, MAX_IMAGES);
          if (shown.length) {
            // Saved files live in the user's folder, so they are on screen at once.
            // The remaining slots fill in when the host search returns.
            render(shown.map(function (entry) {
              return { item: entry.item, entry: entry };
            }), "local");
            retry.hidden = false;
            busy = false;
            cards.forEach(updateCard);
            retry.disabled = false;
            if (shown.length < MAX_IMAGES) fillSuggestions(shown, token);
            return;
          }
          var fillers = await searchWindow(MAX_IMAGES);
          if (token !== runToken) return;
          if (fillers.length) {
            render(fillers.map(function (item) {
              return { item: item, entry: null };
            }), "local");
            retry.hidden = false;
            return;
          }
          showStatus("No images found.");
          retry.hidden = false;
          return;
        }

        // Try again rotates inside the host's cached pool: the host re-serves a
        // candidate only after the pool has been walked, and it never searches again.
        // Nothing here is stored unless the user saves it.
        var previousCards = cards;
        var previousMode = mode;
        try {
          var fresh = await searchWindow(MAX_IMAGES);
          if (token !== runToken) return;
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
      if (typeof options.openExternal === "function") options.openExternal(text);
    });
    dialog._run = function () { return run(false); };
    return dialog;
  }

  function open(word, options) {
    var opts = options || {};
    if (!query(word)) {
      if (typeof opts.notify === "function") opts.notify("No word to search.");
      return Promise.resolve(null);
    }
    if (typeof document === "undefined") return Promise.resolve(null);
    var dialog = buildDialog(word, opts);
    document.body.appendChild(dialog);
    if (typeof dialog.showModal === "function") {
      try { dialog.showModal(); } catch (err) { dialog.setAttribute("open", ""); }
    } else {
      dialog.setAttribute("open", "");
    }
    dialog._run();
    return Promise.resolve(dialog);
  }

  return {
    MAX_IMAGES: MAX_IMAGES,
    query: query,
    searchPhrase: searchPhrase,
    images: images,
    open: open,
  };
});