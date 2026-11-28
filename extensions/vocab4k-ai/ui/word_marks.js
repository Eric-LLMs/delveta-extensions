/* Per-word favorites, star ratings, tags and Markdown notes.
 *
 * One row per word in the `word_marks` collection, keyed by the same
 * "<dataset_id>::<word_id>" identity that `progress` uses, so deleting and
 * re-importing a Data Pack relinks both. The collections `progress`, `review_log`,
 * `progress_summary` and `settings` are never read or written here.
 *
 * A mark is only stored when it carries something: stars, at least one tag, or a
 * note. Ratings are independent of the spaced-review grade. Writes use the row
 * version the host returns, and retry once after a conflict so two quick clicks
 * merge instead of losing the first one.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.VocabWordMarks = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var COLLECTION = "word_marks";
  var PAGE = 200;
  var MAX_TAGS = 30;
  var MAX_TAG_LENGTH = 40;
  var MAX_NOTE_LENGTH = 20000;

  var cache = new Map();

  function iso(ms) {
    return new Date(ms).toISOString();
  }

  function storageApi() {
    var global = typeof globalThis !== "undefined" ? globalThis : null;
    if (global && global.delveta && global.delveta.storage) return global.delveta.storage;
    if (root && root.delveta && root.delveta.storage) return root.delveta.storage;
    return null;
  }

  function normalizeStars(value) {
    if (typeof value === "boolean") return 0;
    var parsed = Number(value);
    if (!Number.isFinite(parsed)) return 0;
    return Math.max(0, Math.min(5, Math.floor(parsed)));
  }

  function normalizeTagName(value) {
    if (typeof value !== "string") return "";
    var text = value
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) return "";
    return text.slice(0, MAX_TAG_LENGTH);
  }

  function normalizeTags(values) {
    var out = [];
    var seen = Object.create(null);
    (Array.isArray(values) ? values : []).forEach(function (raw) {
      var name = normalizeTagName(raw);
      if (!name || seen[name]) return;
      seen[name] = true;
      out.push(name);
    });
    return out.slice(0, MAX_TAGS);
  }

  function normalizeNote(value) {
    if (typeof value !== "string") return "";
    return value.slice(0, MAX_NOTE_LENGTH);
  }

  function hasNote(value) {
    return String(value || "").trim().length > 0;
  }

  function keyOf(word) {
    if (!word) return "";
    return String(word._key || (word._dataset_id && word.word_id
      ? word._dataset_id + "::" + word.word_id
      : ""));
  }

  function normalizeMark(raw, word) {
    var value = raw || {};
    var source = word || {};
    return {
      word_key: String(value.word_key || keyOf(source)),
      dataset_id: String(value.dataset_id || source._dataset_id || ""),
      word_id: String(value.word_id || source.word_id || ""),
      word: String(value.word || source.word || ""),
      stars: normalizeStars(value.stars),
      tags: normalizeTags(value.tags),
      note_md: normalizeNote(value.note_md),
      created_at: typeof value.created_at === "string" ? value.created_at : "",
      updated_at: typeof value.updated_at === "string" ? value.updated_at : "",
    };
  }

  function blankMark(word) {
    return normalizeMark({}, word);
  }

  function get(key) {
    var entry = cache.get(String(key));
    return entry ? entry.value : null;
  }

  function all() {
    return Array.from(cache.values()).map(function (entry) {
      return entry.value;
    });
  }

  function isConflict(err) {
    return Boolean(err) && (err.status === 409 || err.code === "HTTP_409");
  }

  async function loadAll() {
    var storage = storageApi();
    if (!storage) return all();
    var next = new Map();
    var offset = 0;
    while (true) {
      var page = await storage.query(COLLECTION, {
        order: { field: "updated_at", direction: "desc" },
        limit: PAGE,
        offset: offset,
      });
      var items = (page && page.items) || [];
      items.forEach(function (row) {
        if (!row || typeof row.key !== "string") return;
        next.set(row.key, {
          value: normalizeMark(row.value),
          row_version: row.row_version,
        });
      });
      if (items.length < PAGE) break;
      offset += PAGE;
      if (offset > 100000) break;
    }
    cache = next;
    return all();
  }

  async function readRow(storage, key) {
    var row;
    try {
      row = await storage.get(COLLECTION, key);
    } catch (err) {
      // The host answers 404 when the row disappeared between the conflict and
      // this read; the retry must then create the row instead of giving up.
      if (err && (err.status === 404 || err.code === "HTTP_404")) return null;
      throw err;
    }
    if (!row) return null;
    return { value: normalizeMark(row.value), row_version: row.row_version };
  }

  /**
   * Merge `patch` into the word's existing mark and persist it. Returns the saved
   * value, or null when the row became empty and was removed.
   */
  async function save(word, patch, nowMs) {
    var storage = storageApi();
    if (!storage) throw new Error("Storage is not available.");
    var key = keyOf(word);
    if (!key) throw new Error("This word has no stable identity.");
    var moment = nowMs || Date.now();
    // The server row is the only merge base. The cache can be stale — a second window
    // holds its own session, and a rating click there would otherwise write this session's
    // old tags (or note) back as an empty row. Reading first makes every save a merge.
    var entry = await readRow(storage, key);

    for (var attempt = 0; attempt < 3; attempt += 1) {
      var base = entry ? entry.value : blankMark(word);
      var merged = normalizeMark(Object.assign({}, base, patch, {
        word_key: key,
        dataset_id: base.dataset_id || (word && word._dataset_id) || "",
        word_id: base.word_id || (word && word.word_id) || "",
        word: base.word || (word && word.word) || "",
        created_at: base.created_at || iso(moment),
        updated_at: iso(moment),
      }));
      var empty = !merged.stars && !merged.tags.length && !hasNote(merged.note_md);

      if (empty) {
        if (entry) {
          try {
            await storage.remove(COLLECTION, key, entry.row_version);
          } catch (err) {
            if (!isConflict(err) || attempt >= 2) throw err;
            entry = await readRow(storage, key);
            continue;
          }
        }
        cache.delete(key);
        return null;
      }

      try {
        var saved = await storage.put(
          COLLECTION,
          key,
          merged,
          entry ? entry.row_version : null
        );
        var value = normalizeMark(saved && saved.value ? saved.value : merged);
        cache.set(key, {
          value: value,
          row_version: saved ? saved.row_version : null,
        });
        return value;
      } catch (err) {
        if (!isConflict(err) || attempt >= 2) throw err;
        entry = await readRow(storage, key);
      }
    }
    throw new Error("Could not save: the word kept changing.");
  }

  function setStars(word, stars, nowMs) {
    return save(word, { stars: stars }, nowMs);
  }

  function setTags(word, tags, nowMs) {
    return save(word, { tags: tags }, nowMs);
  }

  function setNote(word, note, nowMs) {
    return save(word, { note_md: note }, nowMs);
  }

  function clearCache() {
    cache = new Map();
  }

  return {
    COLLECTION: COLLECTION,
    MAX_TAGS: MAX_TAGS,
    MAX_NOTE_LENGTH: MAX_NOTE_LENGTH,
    normalizeStars: normalizeStars,
    normalizeTagName: normalizeTagName,
    normalizeTags: normalizeTags,
    normalizeNote: normalizeNote,
    normalizeMark: normalizeMark,
    blankMark: blankMark,
    hasNote: hasNote,
    keyOf: keyOf,
    get: get,
    all: all,
    loadAll: loadAll,
    save: save,
    setStars: setStars,
    setTags: setTags,
    setNote: setNote,
    clearCache: clearCache,
  };
});
