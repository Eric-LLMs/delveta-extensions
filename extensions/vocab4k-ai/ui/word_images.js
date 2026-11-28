/* Saved web images for one word, stored beside the packaged media.
 *
 * A saved image is a real file in the user's data folder:
 *
 *   <pack>/media/<unit>/saved-<word>-<word hash>-<image hash>.<ext>
 *
 * so it loads from the same local address as the packaged illustration and never
 * crosses the network. The file name carries the identity: the same image saved twice
 * is one file, and a packaged `01_0001.webp` can never be a target because the host
 * only writes names that start with `saved-`.
 *
 * A word keeps at most three saved images; saving a fourth replaces a randomly chosen
 * older one. The small index (source link, search offset, save time) stays in this
 * origin's localStorage: a per-computer convenience, not account data.
 *
 * Images saved by earlier versions live in the extension's server-side `word_images`
 * collection. The popup moves one word's rows into files the first time that word is
 * opened from a local folder, then deletes the server rows. Rows for words that are
 * never opened again stay on the server, readable only by a version that still knows
 * that collection.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.VocabWordImages = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var MAX_IMAGES = 3;
  // Mirrors the host's accepted offset range. Offsets rotate the candidate list, so
  // wrapping keeps repeated Try again clicks inside the range the bridge forwards.
  var MAX_OFFSET = 200;
  // The host caps one file at 256 KiB; stay under it with room to spare.
  var MAX_BYTES = 200 * 1024;
  var DATA_URL = /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/;
  var INDEX_PREFIX = "vocab4k:word-images:";
  var MIGRATED_PREFIX = "vocab4k:word-images-migrated:";
  var LEGACY_COLLECTION = "word_images";
  var SAVED_FILE = /^saved-([a-z0-9-]+)-([0-9a-f]{8})\.(webp|png|jpg|jpeg|gif)$/;
  var EXTENSIONS = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };

  function bridgeApi() {
    var global = typeof globalThis !== "undefined" ? globalThis : null;
    var bridge = (global && global.delveta) || (root && root.delveta);
    return bridge || null;
  }

  function localData() {
    var bridge = bridgeApi();
    return bridge && bridge.localData ? bridge.localData : null;
  }

  function memory() {
    try {
      return typeof localStorage !== "undefined" ? localStorage : null;
    } catch (err) {
      return null;
    }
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
    return (value >>> 0).toString(16).padStart(8, "0");
  }

  function slugOf(word) {
    var slug = keyOf(word).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    return (slug || "w").slice(0, 30);
  }

  /** Where this card's images belong, or null when no local folder provides it. */
  function contextOf(word) {
    if (!word || typeof word !== "object" || !localData()) return null;
    var grant = String(word._grant_id || "");
    var base = String(word._media_base || "");
    if (!grant || !base) return null;
    // An empty pack path means the chosen folder is the pack itself.
    var pack = String(word._pack_rel || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    var label = keyOf(word.word == null ? "" : word.word);
    if (!label) return null;
    var image = String(word.image || "").replace(/\\/g, "/");
    var slash = image.lastIndexOf("/");
    var dir = slash > 0 ? image.slice(0, slash) : "media/" + String(word.unit_key || "saved");
    if (!dir || dir.indexOf("..") >= 0 || dir.charAt(0) === "/") {
      dir = "media/" + String(word.unit_key || "saved");
    }
    return {
      grant: grant,
      pack: pack,
      dir: dir,
      base: base.charAt(base.length - 1) === "/" ? base : base + "/",
      datasetId: String(word._dataset_id || ""),
      wordId: String(word.word_id || "") || label,
      wordKey: label,
      slug: slugOf(word.word),
      wordHash: digest(label),
    };
  }

  /** True when this card can store images on this computer. */
  function supported(word) {
    return Boolean(contextOf(word));
  }

  function indexKey(ctx) {
    return INDEX_PREFIX + ctx.datasetId + ":" + ctx.wordId;
  }

  function readRows(ctx) {
    var store = memory();
    if (!store) return [];
    try {
      var raw = JSON.parse(store.getItem(indexKey(ctx)) || "[]");
      if (!Array.isArray(raw)) return [];
      return raw.filter(function (row) {
        return row && typeof row.file === "string" && SAVED_FILE.test(row.file.split("/").pop() || "");
      });
    } catch (err) {
      return [];
    }
  }

  function writeRows(ctx, rows) {
    var store = memory();
    if (!store) return;
    try {
      if (rows.length) store.setItem(indexKey(ctx), JSON.stringify(rows));
      else store.removeItem(indexKey(ctx));
    } catch (err) { /* the files remain; the next load rebuilds the index from disk */ }
  }

  function packPath(ctx, file) {
    return ctx.pack ? ctx.pack + "/" + file : file;
  }

  function entryOf(ctx, row) {
    return {
      key: row.file,
      file: row.file,
      hash: row.hash,
      grant_id: ctx.grant,
      grant_path: packPath(ctx, row.file),
      index_key: indexKey(ctx),
      offset: Number(row.offset) || 0,
      savedAt: String(row.saved_at || ""),
      item: {
        src: ctx.base + row.file,
        mime: String(row.mime || ""),
        sourceUrl: String(row.source_url || ""),
      },
    };
  }

  function fileName(ctx, hash, mime) {
    return "saved-" + ctx.slug + "-" + ctx.wordHash + "-" + hash + "." + (EXTENSIONS[mime] || "webp");
  }

  function normalizeOffset(value) {
    var offset = Number(value);
    if (!isFinite(offset) || offset < 0) return 0;
    return Math.min(MAX_OFFSET, Math.floor(offset));
  }

  function rowFor(ctx, hash, mime, options) {
    var opts = options || {};
    return {
      file: ctx.dir + "/" + fileName(ctx, hash, mime),
      hash: hash,
      mime: mime,
      offset: normalizeOffset(opts.offset),
      saved_at: new Date(opts.now == null ? Date.now() : opts.now).toISOString(),
      source_url: typeof opts.sourceUrl === "string" ? opts.sourceUrl : "",
    };
  }

  function decode(dataUrl) {
    var binary = atob(dataUrl.slice(dataUrl.indexOf(",") + 1));
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function mimeOf(dataUrl) {
    return dataUrl.slice(5, dataUrl.indexOf(";"));
  }

  function localOnlyError() {
    var err = new Error("Choose a local data folder to save images on this computer.");
    err.code = "LOCAL_ONLY";
    return err;
  }

  function isMissing(err) {
    return !!err && (err.status === 404 || err.code === "HTTP_404" || err.code === "ENOENT");
  }

  /** Reconcile the stored index with the files actually in the folder. */
  async function syncFromDisk(ctx) {
    var api = localData();
    if (!api) return readRows(ctx);
    var listing;
    try {
      listing = await api.files(ctx.grant, packPath(ctx, ctx.dir));
    } catch (err) {
      return readRows(ctx); // an unreadable folder must not look like a wipe
    }
    if (!Array.isArray(listing)) return readRows(ctx);
    var names = new Set();
    listing.forEach(function (entry) {
      if (entry && entry.type === "file") names.add(String(entry.name || ""));
    });
    var rows = readRows(ctx).filter(function (row) {
      return names.has(row.file.split("/").pop());
    });
    var known = new Set(rows.map(function (row) { return row.file; }));
    var prefix = "saved-" + ctx.slug + "-" + ctx.wordHash + "-";
    listing.forEach(function (entry) {
      if (!entry || entry.type !== "file") return;
      var name = String(entry.name || "");
      if (name.indexOf(prefix) !== 0) return;
      var match = SAVED_FILE.exec(name);
      if (!match) return;
      var file = ctx.dir + "/" + name;
      if (known.has(file)) return;
      var ext = match[3];
      rows.push({
        file: file,
        hash: match[2],
        mime: ext === "jpg" || ext === "jpeg" ? "image/jpeg" : "image/" + ext,
        offset: 0,
        saved_at: "",
        source_url: "",
      });
    });
    writeRows(ctx, rows);
    return rows;
  }

  /**
   * Saved images for one word, oldest first. `options.migrate` also moves that word's
   * rows from the pre-file server collection into the folder and removes them there;
   * only the popup asks for that, so card rendering stays a purely local read.
   */
  async function load(word, options) {
    var ctx = contextOf(word);
    if (!ctx) return { entries: [] };
    if (options && options.migrate) {
      try { await migrateLegacy(ctx); } catch (err) { /* keep whatever is already local */ }
    }
    var rows = await syncFromDisk(ctx);
    rows.sort(function (a, b) {
      var at = String(a.saved_at || "");
      var bt = String(b.saved_at || "");
      if (at && bt && at !== bt) return at < bt ? -1 : 1;
      return String(a.file).localeCompare(String(b.file));
    });
    return { entries: rows.map(function (row) { return entryOf(ctx, row); }) };
  }

  /** Move one word's legacy server rows into the folder, then delete them. */
  async function migrateLegacy(ctx) {
    var store = memory();
    var bridge = bridgeApi();
    var api = bridge && bridge.storage;
    if (!store || !api) return;
    var flag = MIGRATED_PREFIX + ctx.datasetId + ":" + ctx.wordId;
    try {
      if (store.getItem(flag)) return;
    } catch (err) {
      return;
    }
    var page;
    try {
      page = await api.query(LEGACY_COLLECTION, {
        filter: { field: "word_key", op: "eq", value: ctx.wordKey },
        limit: MAX_IMAGES * 4,
      });
    } catch (err) {
      return; // the server may be unreachable; the rows stay and this runs again later
    }
    var legacy = (page && page.items) || [];
    var rows = await syncFromDisk(ctx);
    var pending = 0;
    for (var i = 0; i < legacy.length; i += 1) {
      var row = legacy[i];
      var value = (row && row.value) || {};
      var dataUrl = value.data_url;
      if (typeof dataUrl !== "string" || !DATA_URL.test(dataUrl)) continue;
      try {
        var hash = digest(dataUrl);
        var known = rows.some(function (saved) { return saved.hash === hash; });
        if (!known) {
          if (rows.length >= MAX_IMAGES) continue; // keep the server copy rather than lose it
          var bytes = decode(dataUrl);
          if (bytes.length > MAX_BYTES) continue;
          var target = rowFor(ctx, hash, mimeOf(dataUrl), {
            offset: value.search_offset,
            sourceUrl: value.source_url,
            now: Date.now(),
          });
          rows.push(target);
          writeRows(ctx, rows);
          try {
            await basicWrite(ctx, target, bytes);
          } catch (err) {
            rows.pop();
            writeRows(ctx, rows);
            throw err;
          }
        }
        try {
          await api.remove(LEGACY_COLLECTION, row.key, row.row_version);
        } catch (err) { /* a row that stays is skipped next time */ }
      } catch (err) {
        pending += 1;
      }
    }
    if (!pending) {
      try { store.setItem(flag, "1"); } catch (err) { /* retried next open */ }
    }
  }

  async function basicWrite(ctx, row, bytes) {
    var api = localData();
    if (!api) throw localOnlyError();
    await api.writeImage(ctx.grant, packPath(ctx, row.file), bytes);
  }

  /**
   * Save one image, keeping at most MAX_IMAGES files for the word.
   *
   * The same image is never stored twice. When a fourth distinct image is saved, one
   * already-saved image is removed at random so the newest choice always gets a slot.
   * An oversized image is rejected before anything is evicted.
   */
  async function saveCapped(word, index, item, options) {
    var opts = options || {};
    var ctx = contextOf(word);
    if (!ctx) throw localOnlyError();
    var dataUrl = item && typeof item.dataUrl === "string"
      ? item.dataUrl
      : item && typeof item.data_url === "string" ? item.data_url : "";
    if (!DATA_URL.test(dataUrl)) {
      return { entry: null, evicted: [], duplicate: false, tooLarge: false };
    }
    var mime = mimeOf(dataUrl);
    if (item && typeof item.mime === "string" && item.mime && item.mime !== mime) {
      return { entry: null, evicted: [], duplicate: false, tooLarge: false };
    }
    var bytes;
    try {
      bytes = decode(dataUrl);
    } catch (err) {
      return { entry: null, evicted: [], duplicate: false, tooLarge: false };
    }
    if (bytes.length > MAX_BYTES) {
      return { entry: null, evicted: [], duplicate: false, tooLarge: true };
    }

    var hash = digest(dataUrl);
    var rows = await syncFromDisk(ctx);
    var same = rows.filter(function (row) { return row.hash === hash; })[0] || null;
    if (same) {
      return { entry: entryOf(ctx, same), evicted: [], duplicate: true, tooLarge: false };
    }

    var random = typeof opts.random === "function" ? opts.random : Math.random;
    var remaining = rows.slice();
    var evicted = [];
    while (remaining.length >= MAX_IMAGES) {
      var pick = Math.floor(random() * remaining.length);
      if (!isFinite(pick) || pick < 0) pick = 0;
      if (pick >= remaining.length) pick = remaining.length - 1;
      var victim = remaining.splice(pick, 1)[0];
      await removeOne(entryOf(ctx, victim));
      evicted.push(entryOf(ctx, victim));
    }

    var row = rowFor(ctx, hash, mime, {
      offset: opts.offset,
      now: opts.now,
      sourceUrl: item && item.sourceUrl,
    });
    var next = remaining.concat([row]);
    writeRows(ctx, next);
    try {
      await basicWrite(ctx, row, bytes);
    } catch (err) {
      writeRows(ctx, remaining);
      throw err;
    }
    return {
      entry: entryOf(ctx, row),
      evicted: evicted,
      duplicate: false,
      tooLarge: false,
    };
  }

  /** Remove one saved image. A file already gone counts as removed. */
  async function removeOne(entry) {
    if (!entry || typeof entry.file !== "string" || !entry.grant_id) return false;
    var api = localData();
    if (!api) throw new Error("Local folder access is unavailable.");
    try {
      await api.removeImage(entry.grant_id, entry.grant_path || entry.file);
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
    var store = memory();
    if (store && entry.index_key) {
      try {
        var rows = JSON.parse(store.getItem(entry.index_key) || "[]");
        if (Array.isArray(rows)) {
          var next = rows.filter(function (row) { return row && row.file !== entry.file; });
          if (next.length) store.setItem(entry.index_key, JSON.stringify(next));
          else store.removeItem(entry.index_key);
        }
      } catch (err) { /* the file is gone; a stale row is dropped on the next load */ }
    }
    return true;
  }

  /** Remove every saved image for one word. */
  async function clear(word, options) {
    var loaded = await load(word, options);
    var removed = 0;
    for (var i = 0; i < loaded.entries.length; i += 1) {
      if (await removeOne(loaded.entries[i])) removed += 1;
    }
    return removed;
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

  return {
    MAX_IMAGES: MAX_IMAGES,
    MAX_OFFSET: MAX_OFFSET,
    MAX_BYTES: MAX_BYTES,
    keyOf: keyOf,
    digest: digest,
    supported: supported,
    load: load,
    removeOne: removeOne,
    clear: clear,
    saveCapped: saveCapped,
    nextOffset: nextOffset,
  };
});