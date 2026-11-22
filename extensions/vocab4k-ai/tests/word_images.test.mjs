import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const store = require("../ui/word_images.js");

const JPEG = "data:image/jpeg;base64,/9j/4AAQ";
const PNG = "data:image/png;base64,iVBORw0KGgo=";
const GIF = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
const WEBP = "data:image/webp;base64,UklGRgAAAABXRUJQ";
const NOW = Date.UTC(2026, 0, 1, 0, 0, 0);

function makeStorage(initial = []) {
  const rows = new Map(initial.map((row) => [row.key, { ...row }]));
  let version = 100;
  return {
    rows,
    async query(collection, options = {}) {
      assert.equal(collection, "word_images");
      const filter = options.filter || {};
      let items = Array.from(rows.values()).filter((row) => {
        if (filter.field === "word_key" && filter.op === "eq") {
          return row.value.word_key === filter.value;
        }
        return true;
      });
      const order = options.order || {};
      if (order.field === "index") {
        items.sort((a, b) => a.value.index - b.value.index);
      } else if (order.field === "saved_at") {
        items.sort((a, b) => String(a.value.saved_at).localeCompare(String(b.value.saved_at)));
      }
      if (options.limit != null) items = items.slice(0, options.limit);
      return { items: items.map((row) => ({ ...row })) };
    },
    async get(collection, key) {
      assert.equal(collection, "word_images");
      return rows.has(key) ? { ...rows.get(key) } : null;
    },
    async put(collection, key, value, expected) {
      assert.equal(collection, "word_images");
      const existing = rows.get(key);
      if (existing && expected != null && existing.row_version !== expected) {
        const err = new Error("conflict");
        err.status = 409;
        throw err;
      }
      version += 1;
      const row = { key, value, row_version: version };
      rows.set(key, row);
      return { ...row };
    },
    async remove(collection, key, expected) {
      assert.equal(collection, "word_images");
      const row = rows.get(key);
      if (!row) {
        const err = new Error("missing");
        err.status = 404;
        throw err;
      }
      if (expected != null && row.row_version !== expected) {
        const err = new Error("conflict");
        err.status = 409;
        throw err;
      }
      rows.delete(key);
      return { ...row };
    },
  };
}

function image(dataUrl) {
  return { data_url: dataUrl, mime: dataUrl.slice(5, dataUrl.indexOf(";")) };
}

test("normalizes the word used as the local key", () => {
  assert.equal(store.keyOf("  Take   Off "), "take off");
  assert.equal(store.keyOf(null), "");
});

test("content keys depend on the word and the image, not the card slot", () => {
  assert.equal(store.contentKey("Agree", JPEG), store.contentKey("agree", JPEG));
  assert.notEqual(store.contentKey("agree", JPEG), store.contentKey("agree", PNG));
  assert.ok(store.contentKey("agree", JPEG).startsWith("agree::"));
});

test("accepts both response and local field names and rejects non-image payloads", () => {
  assert.deepEqual(
    store.normalizeItem({ data_url: JPEG, mime: "image/jpeg", source_url: "https://e/a.jpg" }),
    { dataUrl: JPEG, mime: "image/jpeg", sourceUrl: "https://e/a.jpg" },
  );
  assert.deepEqual(store.normalizeItem({ dataUrl: PNG, mime: "image/png" }), {
    dataUrl: PNG,
    mime: "image/png",
    sourceUrl: "",
  });
  assert.equal(store.normalizeItem({ data_url: "https://example.com/a.jpg" }), null);
  assert.equal(store.normalizeItem({ data_url: "data:text/html;base64,PGgxPmhpPC9oMT4=" }), null);
  assert.equal(store.normalizeItem({ data_url: JPEG, mime: "image/png" }), null);
  assert.equal(store.normalizeItem(null), null);
});

test("saveCapped writes one row with its search offset and card position", async () => {
  const storage = makeStorage();
  const result = await store.saveCapped("agree", 1, image(PNG), {
    storage,
    offset: 3,
    now: NOW,
  });

  assert.equal(result.tooLarge, false);
  assert.equal(result.duplicate, false);
  assert.equal(result.entry.index, 1);
  assert.equal(result.entry.offset, 3);
  assert.equal(result.entry.item.dataUrl, PNG);

  const row = storage.rows.get(result.entry.key);
  assert.equal(row.value.word_key, "agree");
  assert.equal(row.value.index, 1);
  assert.equal(row.value.search_offset, 3);
  assert.equal(row.value.saved_at, new Date(NOW).toISOString());
  assert.equal(storage.rows.size, 1);
});

test("saveCapped is idempotent for the same image", async () => {
  const storage = makeStorage();
  const first = await store.saveCapped("agree", 0, image(JPEG), { storage, now: NOW });
  const again = await store.saveCapped("agree", 2, image(JPEG), {
    storage,
    offset: 9,
    now: NOW + 1000,
  });

  assert.equal(again.duplicate, true);
  assert.equal(again.entry.key, first.entry.key);
  assert.equal(storage.rows.size, 1);
  assert.equal(storage.rows.get(first.entry.key).value.search_offset, 0);
});

test("a fourth image replaces one saved image at random", async () => {
  const storage = makeStorage();
  await store.saveCapped("agree", 0, image(JPEG), { storage, now: NOW, offset: 0 });
  await store.saveCapped("agree", 1, image(PNG), { storage, now: NOW + 1000, offset: 3 });
  await store.saveCapped("agree", 2, image(GIF), { storage, now: NOW + 2000, offset: 6 });

  const result = await store.saveCapped("agree", 0, image(WEBP), {
    storage,
    now: NOW + 3000,
    offset: 9,
    random: () => 0,
  });

  assert.equal(result.evicted.length, 1);
  assert.equal(result.evicted[0].item.dataUrl, JPEG);
  assert.equal(storage.rows.size, 3);
  const dataUrls = Array.from(storage.rows.values()).map((row) => row.value.data_url);
  assert.ok(dataUrls.includes(PNG));
  assert.ok(dataUrls.includes(GIF));
  assert.ok(dataUrls.includes(WEBP));
  assert.ok(!dataUrls.includes(JPEG));
});

test("an oversized image is rejected before anything is evicted", async () => {
  const storage = makeStorage();
  await store.saveCapped("agree", 0, image(JPEG), { storage, now: NOW });
  await store.saveCapped("agree", 1, image(PNG), { storage, now: NOW + 1000 });
  await store.saveCapped("agree", 2, image(GIF), { storage, now: NOW + 2000 });

  const big = "data:image/jpeg;base64," + "A".repeat(210 * 1024);
  const result = await store.saveCapped("agree", 0, image(big), { storage, now: NOW + 3000 });

  assert.equal(result.tooLarge, true);
  assert.equal(storage.rows.size, 3);
});

test("load returns saved images oldest first", async () => {
  const storage = makeStorage();
  await store.saveCapped("agree", 2, image(PNG), { storage, now: NOW + 2000, offset: 3 });
  await store.saveCapped("agree", 0, image(JPEG), { storage, now: NOW, offset: 0 });
  await store.saveCapped("other", 0, image(JPEG), { storage, now: NOW });

  const loaded = await store.load("AGREE", storage);

  assert.deepEqual(loaded.entries.map((entry) => entry.item.dataUrl), [JPEG, PNG]);
  assert.deepEqual(loaded.entries.map((entry) => entry.index), [0, 2]);
  assert.deepEqual(loaded.entries.map((entry) => entry.offset), [0, 3]);
});

test("load ignores rows whose value does not match the word or slot", async () => {
  const base = {
    word: "agree",
    mime: "image/jpeg",
    data_url: JPEG,
    source_url: "",
    saved_at: new Date(NOW).toISOString(),
  };
  const storage = makeStorage([
    { key: "agree::a", value: { ...base, word_key: "take off", index: 0 }, row_version: 1 },
    { key: "agree::b", value: { ...base, word_key: "agree", index: 9 }, row_version: 2 },
  ]);

  const loaded = await store.load("agree", storage);
  assert.equal(loaded.entries.length, 0);
});

test("removeOne deletes one saved image and tolerates an already-missing row", async () => {
  const storage = makeStorage();
  const result = await store.saveCapped("agree", 0, image(JPEG), { storage });

  assert.equal(await store.removeOne(result.entry, { storage }), true);
  assert.equal(storage.rows.size, 0);
  assert.equal(await store.removeOne(result.entry, { storage }), true);
});

test("clear removes every saved image for the word only", async () => {
  const storage = makeStorage();
  await store.saveCapped("agree", 0, image(JPEG), { storage });
  await store.saveCapped("agree", 1, image(PNG), { storage });
  await store.saveCapped("other", 0, image(JPEG), { storage });

  const removed = await store.clear("agree", { storage });

  assert.equal(removed, 2);
  assert.equal(storage.rows.size, 1);
  assert.equal(Array.from(storage.rows.values())[0].value.word_key, "other");
});

test("nextOffset advances one batch past the newest saved window", () => {
  assert.equal(store.nextOffset([]), 0);
  assert.equal(store.nextOffset([{ offset: 0 }]), 3);
  assert.equal(store.nextOffset([{ offset: 0 }, { offset: 3 }]), 6);
  assert.equal(store.nextOffset([{ offset: 3 }, { offset: 0 }]), 6);
  assert.equal(store.nextOffset([{ offset: 200 }]), 2);
  assert.equal(store.nextOffset(null), 0);
});
