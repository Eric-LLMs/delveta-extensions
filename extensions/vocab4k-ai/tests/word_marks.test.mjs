import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const marks = require("../ui/word_marks.js");

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function fakeStorage() {
  const rows = new Map();
  let version = 0;
  return {
    rows,
    async get(collection, key) {
      const row = rows.get(key);
      return row ? { key, value: clone(row.value), row_version: row.row_version } : null;
    },
    async query(collection, options = {}) {
      const order = options.order || { field: "updated_at", direction: "desc" };
      const items = Array.from(rows.entries()).map(([key, row]) => ({
        key, value: clone(row.value), row_version: row.row_version,
      }));
      items.sort((a, b) => {
        const left = String(a.value[order.field] || "");
        const right = String(b.value[order.field] || "");
        const diff = left < right ? -1 : left > right ? 1 : 0;
        return order.direction === "desc" ? -diff : diff;
      });
      const offset = options.offset || 0;
      const limit = options.limit || 50;
      return { items: items.slice(offset, offset + limit), limit, offset };
    },
    async put(collection, key, value, expected) {
      const row = rows.get(key);
      if (expected != null && (!row || row.row_version !== expected)) {
        const err = new Error("write conflict");
        err.status = 409;
        throw err;
      }
      version += 1;
      const next = { value: clone(value), row_version: version };
      rows.set(key, next);
      return { key, value: clone(value), row_version: version };
    },
    async remove(collection, key, expected) {
      const row = rows.get(key);
      if (!row) return false;
      if (expected != null && row.row_version !== expected) {
        const err = new Error("write conflict");
        err.status = 409;
        throw err;
      }
      rows.delete(key);
      return true;
    },
  };
}

const WORD = {
  _key: "vocab4k-book-1::U0306",
  _dataset_id: "vocab4k-book-1",
  word_id: "U0306",
  word: "because",
};

test("stars are clamped to 0..5 and reject booleans", () => {
  assert.equal(marks.normalizeStars(0), 0);
  assert.equal(marks.normalizeStars(3.9), 3);
  assert.equal(marks.normalizeStars(9), 5);
  assert.equal(marks.normalizeStars(-2), 0);
  assert.equal(marks.normalizeStars("4"), 4);
  assert.equal(marks.normalizeStars(true), 0);
  assert.equal(marks.normalizeStars(NaN), 0);
});

test("tag names are trimmed, whitespace-collapsed and capped", () => {
  assert.equal(marks.normalizeTagName("  exam   prep "), "exam prep");
  assert.equal(marks.normalizeTagName("\u0000"), "");
  assert.equal(marks.normalizeTagName("x".repeat(80)).length, 40);
});

test("tags are deduped, emptied and capped", () => {
  assert.deepEqual(marks.normalizeTags([" exam ", "exam", "", null, "travel"]), ["exam", "travel"]);
  assert.deepEqual(marks.normalizeTags("exam"), []);
  assert.equal(marks.normalizeTags(Array.from({ length: 40 }, (_, i) => "t" + i)).length, marks.MAX_TAGS);
});

test("a mark normalizes missing fields and drops unknown ones", () => {
  assert.deepEqual(marks.normalizeMark({ stars: 4, tags: ["exam"], extra: 1 }, WORD), {
    word_key: "vocab4k-book-1::U0306",
    dataset_id: "vocab4k-book-1",
    word_id: "U0306",
    word: "because",
    stars: 4,
    tags: ["exam"],
    note_md: "",
    created_at: "",
    updated_at: "",
  });
});

test("notes keep Markdown whitespace but are length-capped", () => {
  assert.equal(marks.normalizeNote("a\n\nb"), "a\n\nb");
  assert.equal(marks.normalizeNote(null), "");
  assert.equal(marks.normalizeNote("x".repeat(marks.MAX_NOTE_LENGTH + 10)).length, marks.MAX_NOTE_LENGTH);
  assert.equal(marks.hasNote("   "), false);
  assert.equal(marks.hasNote("# title"), true);
});

test("save creates a row, merges patches and unstar keeps tags and notes", async () => {
  marks.clearCache();
  globalThis.delveta = { storage: fakeStorage() };

  const starred = await marks.save(WORD, { stars: 4, tags: ["exam"] }, 1000);
  assert.equal(starred.stars, 4);
  assert.deepEqual(starred.tags, ["exam"]);

  const noted = await marks.save(WORD, { note_md: "## because\n\nreason" }, 2000);
  assert.equal(noted.stars, 4);
  assert.deepEqual(noted.tags, ["exam"]);
  assert.equal(noted.note_md, "## because\n\nreason");

  const unstarred = await marks.save(WORD, { stars: 0 }, 3000);
  assert.equal(unstarred.stars, 0);
  assert.deepEqual(unstarred.tags, ["exam"]);
  assert.equal(unstarred.note_md, "## because\n\nreason");
});

test("a mark with no stars, tags or note removes the row", async () => {
  marks.clearCache();
  const storage = fakeStorage();
  globalThis.delveta = { storage };

  await marks.save(WORD, { stars: 3 }, 1000);
  const removed = await marks.save(WORD, { stars: 0 }, 2000);
  assert.equal(removed, null);
  assert.equal(storage.rows.size, 0);
  assert.equal(marks.get(WORD._key), null);
});

test("a note alone keeps the row but is not a favorite", async () => {
  marks.clearCache();
  const storage = fakeStorage();
  globalThis.delveta = { storage };

  const noted = await marks.save(WORD, { note_md: "# note" }, 1000);
  assert.equal(noted.stars, 0);
  assert.deepEqual(noted.tags, []);
  assert.equal(storage.rows.size, 1);

  const cleared = await marks.save(WORD, { note_md: "" }, 2000);
  assert.equal(cleared, null);
  assert.equal(storage.rows.size, 0);
});

test("loadAll pages every row into the cache", async () => {
  marks.clearCache();
  const storage = fakeStorage();
  globalThis.delveta = { storage };
  for (let i = 0; i < 205; i += 1) {
    const word = Object.assign({}, WORD, {
      _key: "ds::w" + i,
      word_id: "w" + i,
      word: "word" + i,
    });
    await marks.save(word, { stars: (i % 5) + 1 }, 1000 + i);
  }
  marks.clearCache();
  const rows = await marks.loadAll();
  assert.equal(rows.length, 205);
  assert.ok(marks.get("ds::w204"));
});

test("a conflict is retried against the fresh row version", async () => {
  marks.clearCache();
  const storage = fakeStorage();
  globalThis.delveta = { storage };

  await marks.save(WORD, { stars: 2, tags: ["exam"] }, 1000);
  assert.equal(marks.get(WORD._key).stars, 2);
  // Another writer moves the row on while the cache still holds the old version.
  await storage.put(marks.COLLECTION, WORD._key, Object.assign(
    {}, storage.rows.get(WORD._key).value, { tags: ["exam", "travel"] }
  ), null);

  const merged = await marks.save(WORD, { stars: 4 }, 2000);
  assert.equal(merged.stars, 4);
  assert.deepEqual(merged.tags, ["exam", "travel"]);
});

test("a row deleted during a conflict is recreated on retry", async () => {
  marks.clearCache();
  const storage = fakeStorage();
  globalThis.delveta = { storage };

  await marks.save(WORD, { stars: 2 }, 1000);
  storage.rows.delete(WORD._key);
  storage.get = async () => {
    const err = new Error("no such item");
    err.status = 404;
    throw err;
  };

  const recreated = await marks.save(WORD, { stars: 5 }, 2000);
  assert.equal(recreated.stars, 5);
  assert.equal(storage.rows.size, 1);
});

test("a stale cache from another window cannot erase tags", async () => {
  marks.clearCache();
  const storage = fakeStorage();
  globalThis.delveta = { storage };

  await marks.save(WORD, { stars: 3 }, 1000);
  // Another window adds a tag behind this one's back and moves the row on, while this
  // window still holds the star-only value it happened to load.
  const row = storage.rows.get(WORD._key);
  await storage.put(marks.COLLECTION, WORD._key, Object.assign({}, row.value, {
    tags: ["travel"],
  }), null);
  assert.deepEqual(marks.get(WORD._key).tags, []);

  const starred = await marks.save(WORD, { stars: 5 }, 2000);
  assert.equal(starred.stars, 5);
  assert.deepEqual(starred.tags, ["travel"]);
  assert.deepEqual(storage.rows.get(WORD._key).value.tags, ["travel"]);
});
