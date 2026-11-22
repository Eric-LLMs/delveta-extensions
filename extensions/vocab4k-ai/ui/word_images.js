/* Saved web images for one word.
 *
 * Images live in the extension's own `word_images` collection: one row per image, so
 * a single image stays below the host's per-value byte limit and one oversized result
 * never blocks the rest. A word keeps at most three saved images; saving a fourth
 * replaces a randomly chosen older one.
 *
 * Rows are keyed by a hash of the image itself, not by a card position: the same image
 * saved twice is one row, and two batches can never overwrite each other's rows. Each
 * row records the search offset it came from, so a later Try again continues after the
 * window the user has already seen.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.VocabWordImages = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var COLLECTION = "word_images";
  var MAX_IMAGES = 3;
  // The host rejects a storage value over 256 KiB. Keep headroom for JSON quoting
  // and the row fields themselves.
  var MAX_ROW_BYTES = 200 * 1024;
  // Mirrors the host's accepted offset range. Offsets rotate the candidate list, so
  // wrapping keeps repeated Try again clicks inside the range the bridge forwards.
  var MAX_OFFSET = 200;
  var LOAD_LIMIT = 50;
  var DATA_URL = /^data:image\/(?:jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/;

  function storageApi() {
    var global = typeof globalThis !== "undefined" ? globalThis : null;
    if (global && global.delveta && global.delveta.storage) return global.delveta.storage;
    if (root && root.delveta && root.delveta.storage) return root.delveta.storage;
    return null;
  }

  function keyOf(word) {
    return String(word == null ? "" : word).trim().replace(/\s+/g, " ").toLowerCase();
  }

  function digest(text) {
    var value = 2166136261;
    for (var i = 0; i < text.length; i += 1) {
      value ^= text.charCodeAt(i);
      value = Math.imul(value, 16777619);
    }
    return (value >>> 0).toString(16) + "-" + text.length.toString(36);
  }

  function contentKey(word, dataUrl) {
    return keyOf(word).slice(0, 120) + "::" + digest(String(dataUrl || ""));
  }

  function byteLength(text) {
    if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(text).length;
    if (typeof Buffer !== "undefined") return Buffer.byteLength(text, "utf8");
    return unescape(encodeURIComponent(text)).length;
  }

  function normalizeItem(item) {
    if (!item) return null;
    var dataUrl = typeof item.data_url === "string" ? item.data_url : item.dataUrl;
    if (typeof dataUrl !== "string" || !DATA_URL.test(dataUrl)) return null;
    var mime = typeof item.mime === "string" ? item.mime : "";
    if (mime && dataUrl.indexOf("data:" + mime + ";") !== 0) return null;
    var sourceUrl = typeof item.source_url === "string" ? item.source_url : item.sourceUrl;
    return {
      dataUrl: dataUrl,
      mime: mime,
      sourceUrl: typeof sourceUrl === "string" ? sourceUrl : "",
    };
  }

  function normalizeOffset(value) {
    var offset = Number(value);
    if (!isFinite(offset) || offset < 0) return 0;
    return Math.min(MAX_OFFSET, Math.floor(offset));
  }

  function offsetOf(row) {
    var value = row && row.value ? row.value : {};
    return normalizeOffset(value.search_offset);
  }

  function rowValue(word, index, item, offset, now) {
    return {
      image_key: contentKey(word, item.dataUrl),
      word_key: keyOf(word),
      word: String(word == null ? "" : word).trim(),
      index: index,
      mime: item.mime,
      data_url: item.dataUrl,
      source_url: item.sourceUrl,
      search_offset: offset,
      saved_at: new Date(now == null ? Date.now() : now).toISOString(),
    };
  }

  function rowToEntry(row) {
    if (!row || !row.value) return null;
    var value = row.value;
    if (typeof value.word_key !== "string" || value.word_key !== keyOf(value.word)) return null;
    var index = Number(value.index);
    if (!isFinite(index) || index < 0 || index >= MAX_IMAGES) return null;
    var item = normalizeItem({
      data_url: value.data_url,
      mime: value.mime,
      source_url: value.source_url,
    });
    if (!item) return null;
    return {
      key: row.key,
      rowVersion: row.row_version,
      index: Math.floor(index),
      offset: offsetOf(row),
      savedAt: typeof value.saved_at === "string" ? value.saved_at : "",
      item: item,
    };
  }

  /** Offset for the next Try again: one batch past the newest saved image. */
  function nextOffset(entries) {
    var highest = -MAX_IMAGES;
    (Array.isArray(entries) ? entries : []).forEach(function (entry) {
      var value = Number(entry && entry.offset);
      if (isFinite(value) && value > highest) highest = value;
    });
    if (highest < 0) return 0;
    return (highest + MAX_IMAGES) % (MAX_OFFSET + 1);
  }

  async function load(word, storage) {
    var api = storage || storageApi();
    var key = keyOf(word);
    if (!api || !key) return { entries: [] };
    var page = await api.query(COLLECTION, {
      filter: { field: "word_key", op: "eq", value: key },
      order: { field: "saved_at", direction: "asc" },
      limit: LOAD_LIMIT,
    });
    var rows = (page && page.items) || [];
    var entries = [];
    rows.forEach(function (row) {
      var entry = rowToEntry(row);
      if (entry) entries.push(entry);
    });
    return { entries: entries };
  }

  function isMissing(err) {
    return !!err && (err.status === 404 || err.code === "HTTP_404");
  }

  function isConflict(err) {
    return !!err && (err.status === 409 || err.code === "HTTP_409");
  }

  /** Write one row. Content keys make this idempotent for the same image. */
  async function writeOne(word, index, item, offset, now, api) {
    var value = rowValue(word, index, item, offset, now);
    if (byteLength(JSON.stringify(value)) > MAX_ROW_BYTES) return null;
    var existing = null;
    try {
      existing = await api.get(COLLECTION, value.image_key);
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
    var row;
    try {
      row = await api.put(COLLECTION, value.image_key, value, existing ? existing.row_version : null);
    } catch (err) {
      if (!isConflict(err)) throw err;
      var current = await api.get(COLLECTION, value.image_key);
      row = await api.put(COLLECTION, value.image_key, value, current ? current.row_version : null);
    }
    return {
      key: value.image_key,
      rowVersion: row && row.row_version != null ? row.row_version : null,
      index: index,
      offset: value.search_offset,
      savedAt: value.saved_at,
      item: item,
    };
  }

  /** Remove one saved image. A row already gone counts as removed. */
  async function removeOne(entry, options) {
    var opts = options || {};
    var api = opts.storage || storageApi();
    if (!api) throw new Error("Storage is not available.");
    if (!entry || typeof entry.key !== "string" || !entry.key) return false;
    try {
      await api.remove(COLLECTION, entry.key, entry.rowVersion == null ? null : entry.rowVersion);
      return true;
    } catch (err) {
      if (isMissing(err)) return true;
      if (!isConflict(err)) throw err;
      var current = null;
      try {
        current = await api.get(COLLECTION, entry.key);
      } catch (readErr) {
        if (isMissing(readErr)) return true;
        throw readErr;
      }
      if (!current) return true;
      await api.remove(COLLECTION, entry.key, current.row_version);
      return true;
    }
  }

  /** Remove every saved image for one word. */
  async function clear(word, options) {
    var opts = options || {};
    var api = opts.storage || storageApi();
    if (!api) throw new Error("Storage is not available.");
    var loaded = await load(word, api);
    var removed = 0;
    for (var i = 0; i < loaded.entries.length; i += 1) {
      if (await removeOne(loaded.entries[i], { storage: api })) removed += 1;
    }
    return removed;
  }

  /**
   * Save one image, keeping at most MAX_IMAGES rows for the word.
   *
   * The same image is never stored twice. When a fourth distinct image is saved, one
   * already-saved image is removed at random so the newest choice always gets a slot.
   * An oversized image is rejected before anything is evicted.
   */
  async function saveCapped(word, index, item, options) {
    var opts = options || {};
    var api = opts.storage || storageApi();
    if (!api) throw new Error("Storage is not available.");
    var normalized = normalizeItem(item);
    if (!normalized) {
      return { entry: null, evicted: [], duplicate: false, tooLarge: false };
    }
    var offset = normalizeOffset(opts.offset);
    var value = rowValue(word, index, normalized, offset, opts.now);
    if (byteLength(JSON.stringify(value)) > MAX_ROW_BYTES) {
      return { entry: null, evicted: [], duplicate: false, tooLarge: true };
    }

    var loaded = await load(word, api);
    var same = null;
    loaded.entries.forEach(function (entry) {
      if (!same && entry.item.dataUrl === normalized.dataUrl) same = entry;
    });
    if (same) {
      return { entry: same, evicted: [], duplicate: true, tooLarge: false };
    }

    var random = typeof opts.random === "function" ? opts.random : Math.random;
    var remaining = loaded.entries.slice();
    var evicted = [];
    while (remaining.length >= MAX_IMAGES) {
      var pick = Math.floor(random() * remaining.length);
      if (!isFinite(pick) || pick < 0) pick = 0;
      if (pick >= remaining.length) pick = remaining.length - 1;
      var victim = remaining.splice(pick, 1)[0];
      await removeOne(victim, { storage: api });
      evicted.push(victim);
    }

    var entry = await writeOne(word, index, normalized, offset, opts.now, api);
    return { entry: entry, evicted: evicted, duplicate: false, tooLarge: false };
  }

  return {
    COLLECTION: COLLECTION,
    MAX_IMAGES: MAX_IMAGES,
    MAX_ROW_BYTES: MAX_ROW_BYTES,
    MAX_OFFSET: MAX_OFFSET,
    keyOf: keyOf,
    contentKey: contentKey,
    normalizeItem: normalizeItem,
    rowToEntry: rowToEntry,
    nextOffset: nextOffset,
    load: load,
    removeOne: removeOne,
    clear: clear,
    saveCapped: saveCapped,
  };
});
