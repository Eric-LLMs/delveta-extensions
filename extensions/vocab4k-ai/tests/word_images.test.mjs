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
const MEDIA = "ext://u1.vocab4k-ai/__localdata/g1/book-4/";

function image(dataUrl) {
  return { dataUrl: dataUrl, mime: dataUrl.slice(5, dataUrl.indexOf(";")) };
}

function word(overrides = {}) {
  return {
    word: "agree",
    word_id: "w0001",
    unit_key: "b01u01",
    image: "media/b01u01/01_0001.webp",
    _dataset_id: "vocab4k-book-4",
    _grant_id: "g1",
    _pack_rel: "book-4",
    _media_base: MEDIA,
    ...overrides,
  };
}

class MemoryStorage {
  constructor() { this.map = new Map(); }
  getItem(key) { return this.map.has(key) ? this.map.get(key) : null; }
  setItem(key, value) { this.map.set(key, String(value)); }
  removeItem(key) { this.map.delete(key); }
}

function trimSlash(value) {
  return String(value == null ? "" : value).replace(/^\/+|\/+$/g, "");
}

// An in-memory stand-in for the host bridge: one grant ("g1") holding a pack at
// book-4, one directory level per `files` call, and the two write methods.
function makeWorld(options = {}) {
  const files = new Map(Object.entries(options.files || {}));
  const rows = new Map((options.rows || []).map((row) => [row.key, { ...row }]));
  let queries = 0;
  const localData = {
    async files(grantId, relative) {
      assert.equal(grantId, "g1");
      const base = trimSlash(relative);
      const seen = new Map();
      for (const key of files.keys()) {
        if (base && !key.startsWith(base + "/")) continue;
        const rest = base ? key.slice(base.length + 1) : key;
        if (!rest) continue;
        const slash = rest.indexOf("/");
        const name = slash >= 0 ? rest.slice(0, slash) : rest;
        seen.set(name, slash >= 0 ? "dir" : "file");
      }
      return Array.from(seen, ([name, type]) => ({ name, type }));
    },
    async writeImage(grantId, relative, bytes) {
      assert.equal(grantId, "g1");
      files.set(trimSlash(relative), Uint8Array.from(bytes));
      return { relative: trimSlash(relative), bytes: bytes.length };
    },
    async removeImage(grantId, relative) {
      assert.equal(grantId, "g1");
      if (!files.delete(trimSlash(relative))) {
        const err = new Error("missing");
        err.code = "ENOENT";
        throw err;
      }
      return { relative: trimSlash(relative), removed: true };
    },
  };
  const storage = {
    async query(collection, opts = {}) {
      assert.equal(collection, "word_images");
      queries += 1;
      const filter = opts.filter || {};
      const items = Array.from(rows.values()).filter((row) => (
        filter.field === "word_key" ? row.value.word_key === filter.value : true
      ));
      return { items: items.map((row) => ({ ...row })) };
    },
    async remove(collection, key) {
      assert.equal(collection, "word_images");
      rows.delete(key);
      return { key };
    },
  };
  return { files, rows, localData, storage, queries: () => queries };
}

function install(world) {
  globalThis.delveta = { localData: world.localData, storage: world.storage };
  globalThis.localStorage = new MemoryStorage();
}

function reset() {
  delete globalThis.delveta;
  delete globalThis.localStorage;
}

function baseFiles() {
  return {
    "book-4/media/b01u01/01_0001.webp": Uint8Array.of(1, 2, 3),
    "book-4/data/words.json": Uint8Array.of(4),
  };
}

function savedFiles(world) {
  return Array.from(world.files.keys()).filter((key) => key.includes("/saved-"));
}

test("digest is a stable eight-hex value", () => {
  assert.match(store.digest("agree"), /^[0-9a-f]{8}$/);
  assert.equal(store.digest(PNG), store.digest(PNG));
  assert.notEqual(store.digest(PNG), store.digest(JPEG));
});

test("a card with no local folder cannot store images", async () => {
  install(makeWorld({ files: baseFiles() }));
  try {
    const serverWord = word({ _grant_id: "", _pack_rel: "", _media_base: "" });
    assert.equal(store.supported(serverWord), false);
    await assert.rejects(
      store.saveCapped(serverWord, 0, image(PNG), {}),
      (err) => err.code === "LOCAL_ONLY",
    );
    assert.deepEqual(await store.load(serverWord), { entries: [] });
  } finally {
    reset();
  }
});

test("a saved image becomes a file next to the packaged media", async () => {
  const world = makeWorld({ files: baseFiles() });
  install(world);
  try {
    const result = await store.saveCapped(word(), 0, image(PNG), { offset: 3, now: NOW });

    assert.equal(result.tooLarge, false);
    assert.equal(result.duplicate, false);
    const name = result.entry.file.split("/").pop();
    assert.match(name, /^saved-agree-[0-9a-f]{8}-[0-9a-f]{8}\.png$/);
    assert.ok(result.entry.file.startsWith("media/b01u01/"));
    assert.equal(result.entry.item.src, MEDIA + result.entry.file);
    assert.ok(world.files.has("book-4/" + result.entry.file));
    // The packaged illustration is untouched.
    assert.deepEqual(Array.from(world.files.get("book-4/media/b01u01/01_0001.webp")), [1, 2, 3]);
    assert.equal(world.rows.size, 0, "no server row is written");
  } finally {
    reset();
  }
});

test("the same image is stored once", async () => {
  const world = makeWorld({ files: baseFiles() });
  install(world);
  try {
    const first = await store.saveCapped(word(), 0, image(JPEG), { now: NOW, offset: 0 });
    const again = await store.saveCapped(word(), 2, image(JPEG), { now: NOW + 1000, offset: 9 });

    assert.equal(again.duplicate, true);
    assert.equal(again.entry.file, first.entry.file);
    assert.equal(savedFiles(world).length, 1);
    assert.equal(first.entry.offset, 0);
    const kept = (await store.load(word())).entries[0];
    assert.equal(kept.offset, 0, "the original search offset is kept");
  } finally {
    reset();
  }
});

test("a fourth image replaces one saved image at random", async () => {
  const world = makeWorld({ files: baseFiles() });
  install(world);
  try {
    await store.saveCapped(word(), 0, image(JPEG), { now: NOW, offset: 0 });
    await store.saveCapped(word(), 1, image(PNG), { now: NOW + 1000, offset: 3 });
    await store.saveCapped(word(), 2, image(GIF), { now: NOW + 2000, offset: 6 });

    const result = await store.saveCapped(word(), 0, image(WEBP), {
      now: NOW + 3000,
      offset: 9,
      random: () => 0,
    });

    assert.equal(result.evicted.length, 1);
    const evicted = result.evicted[0].file;
    assert.ok(!world.files.has("book-4/" + evicted), "the evicted file is gone");
    assert.equal(savedFiles(world).length, 3);

    const kept = (await store.load(word())).entries.map((entry) => entry.file);
    assert.ok(kept.includes(result.entry.file));
    assert.ok(!kept.includes(evicted));
  } finally {
    reset();
  }
});

test("an oversized image is rejected before anything is evicted", async () => {
  const world = makeWorld({ files: baseFiles() });
  install(world);
  try {
    await store.saveCapped(word(), 0, image(JPEG), { now: NOW });
    await store.saveCapped(word(), 1, image(PNG), { now: NOW + 1000 });
    await store.saveCapped(word(), 2, image(GIF), { now: NOW + 2000 });

    const big = "data:image/jpeg;base64," + Buffer.alloc(210 * 1024, 65).toString("base64");
    const result = await store.saveCapped(word(), 0, image(big), { now: NOW + 3000 });

    assert.equal(result.tooLarge, true);
    assert.equal(savedFiles(world).length, 3);
    assert.equal(world.rows.size, 0);
  } finally {
    reset();
  }
});

test("load returns saved images oldest first and ignores other files", async () => {
  const world = makeWorld({ files: baseFiles() });
  install(world);
  try {
    await store.saveCapped(word(), 2, image(PNG), { now: NOW + 2000, offset: 3 });
    await store.saveCapped(word(), 0, image(JPEG), { now: NOW, offset: 0 });
    await store.saveCapped(word({ word: "take off", word_id: "w0002" }), 0, image(JPEG), { now: NOW });

    const loaded = await store.load(word());

    assert.deepEqual(loaded.entries.map((entry) => entry.item.mime), ["image/jpeg", "image/png"]);
    assert.deepEqual(loaded.entries.map((entry) => entry.offset), [0, 3]);
    assert.ok(loaded.entries.every((entry) => entry.file.includes("/saved-agree-")));

    const other = await store.load(word({ word: "take off", word_id: "w0002" }));
    assert.equal(other.entries.length, 1);
    assert.ok(other.entries[0].file.includes("/saved-take-off-"));
  } finally {
    reset();
  }
});

test("removeOne deletes the file and its index row", async () => {
  const world = makeWorld({ files: baseFiles() });
  install(world);
  try {
    const saved = await store.saveCapped(word(), 0, image(JPEG), {});
    assert.equal(await store.removeOne(saved.entry), true);
    assert.ok(!world.files.has("book-4/" + saved.entry.file));
    assert.equal((await store.load(word())).entries.length, 0);
    assert.equal(await store.removeOne(saved.entry), true, "a file already gone counts as removed");
  } finally {
    reset();
  }
});

test("clear removes every saved image for one word only", async () => {
  const world = makeWorld({ files: baseFiles() });
  install(world);
  try {
    await store.saveCapped(word(), 0, image(JPEG), {});
    await store.saveCapped(word(), 1, image(PNG), {});
    await store.saveCapped(word({ word: "take off", word_id: "w0002" }), 0, image(JPEG), {});

    assert.equal(await store.clear(word()), 2);
    assert.equal(savedFiles(world).length, 1);
    assert.equal((await store.load(word())).entries.length, 0);
    assert.equal((await store.load(word({ word: "take off", word_id: "w0002" }))).entries.length, 1);
  } finally {
    reset();
  }
});

test("legacy server rows move into the folder once and are deleted there", async () => {
  const world = makeWorld({
    files: baseFiles(),
    rows: [{
      key: "agree::abc",
      row_version: 4,
      value: {
        word_key: "agree",
        data_url: PNG,
        mime: "image/png",
        source_url: "https://example.com/a.png",
        search_offset: 3,
        saved_at: new Date(NOW).toISOString(),
      },
    }],
  });
  install(world);
  try {
    const loaded = await store.load(word(), { migrate: true });
    assert.equal(loaded.entries.length, 1);
    assert.equal(loaded.entries[0].item.sourceUrl, "https://example.com/a.png");
    assert.equal(loaded.entries[0].offset, 3);
    assert.equal(world.rows.size, 0, "the server row is deleted after the file is written");
    assert.equal(savedFiles(world).length, 1);

    const queries = world.queries();
    await store.load(word(), { migrate: true });
    assert.equal(world.queries(), queries, "the migration runs once per word");
  } finally {
    reset();
  }
});

test("an unreachable server keeps the legacy rows for a later attempt", async () => {
  const world = makeWorld({ files: baseFiles() });
  world.storage.query = async () => {
    const err = new Error("offline");
    err.code = "BRIDGE_TIMEOUT";
    throw err;
  };
  install(world);
  try {
    const loaded = await store.load(word(), { migrate: true });
    assert.deepEqual(loaded.entries, []);
    // No flag: a later open asks the server again.
    assert.equal(globalThis.localStorage.getItem("vocab4k:word-images-migrated:vocab4k-book-4:w0001"), null);
  } finally {
    reset();
  }
});

test("a pack chosen as the folder itself stores images in that folder", async () => {
  const world = makeWorld({
    files: { "media/b01u01/01_0001.webp": Uint8Array.of(1, 2, 3) },
  });
  install(world);
  try {
    const rootWord = word({
      _pack_rel: "",
      _media_base: "ext://u1.vocab4k-ai/__localdata/g1/",
    });
    assert.equal(store.supported(rootWord), true);

    const result = await store.saveCapped(rootWord, 0, image(PNG), { offset: 1, now: NOW });
    assert.ok(result.entry.file.startsWith("media/b01u01/saved-agree-"));
    assert.equal(result.entry.item.src, "ext://u1.vocab4k-ai/__localdata/g1/" + result.entry.file);
    assert.ok(world.files.has(result.entry.file));

    const loaded = await store.load(rootWord);
    assert.equal(loaded.entries.length, 1);
    assert.equal(loaded.entries[0].file, result.entry.file);
  } finally {
    reset();
  }
});

test("nextOffset advances one batch past the newest saved window", () => {
  assert.equal(store.nextOffset([]), 0);
  assert.equal(store.nextOffset([{ offset: 0 }]), 3);
  assert.equal(store.nextOffset([{ offset: 0 }, { offset: 3 }]), 6);
  assert.equal(store.nextOffset([{ offset: 3 }, { offset: 0 }]), 6);
  assert.equal(store.nextOffset([{ offset: 200 }]), 2);
  assert.equal(store.nextOffset(null), 0);
});