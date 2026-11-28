import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const localData = require("../ui/local_data.js");

function withHost(tree, datapacks, run) {
  const previous = {
    delveta: globalThis.delveta,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
  };
  const store = new Map();
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };
  globalThis.delveta = {
    localData: {
      list: async () => [{ grant_id: "g1", label: "Course", available: true }],
      pickDirectory: async () => ({ grant_id: "g2", label: "Picked", available: true }),
      revoke: async () => ({ revoked: true, grants: [] }),
      files: async (_grant, relative) => tree[relative] || [],
      url: (grant, relative) =>
        `ext://u1.vocab4k-ai/__localdata/${grant}/${relative}`,
    },
  };
  globalThis.fetch = async (href) => {
    const match = String(href).split("__localdata/g1/")[1];
    if (!(match in datapacks)) {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => datapacks[match] };
  };
  const restore = () => {
    globalThis.delveta = previous.delveta;
    globalThis.localStorage = previous.localStorage;
    globalThis.fetch = previous.fetch;
  };
  return Promise.resolve()
    .then(() => run(store))
    .finally(restore);
}

const PACK = {
  dataset_id: "vocab4k-book-4",
  title: "Book 4",
  version: "abc",
  record_count: 2,
  data_file: "data/words.json",
  media_root: "media",
};

test("discover finds a pack at the chosen root", async () => {
  const tree = {
    "": [
      { name: "datapack.json", type: "file" },
      { name: "data", type: "dir" },
      { name: "media", type: "dir" },
    ],
  };
  await withHost(tree, { "datapack.json": PACK }, async () => {
    const packs = await localData.discover("g1");
    assert.equal(packs.length, 1);
    assert.equal(packs[0].rel, "");
    assert.equal(packs[0].dataset_id, "vocab4k-book-4");
    assert.equal(packs[0].data_file, "data/words.json");
  });
});

test("discover walks pack directories but never enters media or hidden dirs", async () => {
  const tree = {
    "": [
      { name: "media", type: "dir" },
      { name: ".cache", type: "dir" },
      { name: "vocab4k-book-4", type: "dir" },
      { name: "vocab4k-book-5", type: "dir" },
    ],
    "vocab4k-book-4": [{ name: "datapack.json", type: "file" }],
    "vocab4k-book-5": [{ name: "datapack.json", type: "file" }],
    media: [{ name: "datapack.json", type: "file" }],
    ".cache": [{ name: "datapack.json", type: "file" }],
  };
  const packs = {
    "vocab4k-book-4/datapack.json": { ...PACK, dataset_id: "book-4" },
    "vocab4k-book-5/datapack.json": { ...PACK, dataset_id: "book-5" },
    "media/datapack.json": { ...PACK, dataset_id: "should-not-load" },
    ".cache/datapack.json": { ...PACK, dataset_id: "should-not-load" },
  };
  await withHost(tree, packs, async () => {
    const found = await localData.discover("g1");
    assert.deepEqual(
      found.map((pack) => pack.dataset_id).sort(),
      ["book-4", "book-5"],
    );
  });
});

test("loadDataset uses the pack relative paths and a slash-terminated media base", async () => {
  const tree = {
    "": [{ name: "book-4", type: "dir" }],
    "book-4": [{ name: "datapack.json", type: "file" }],
  };
  const datapacks = {
    "book-4/datapack.json": { ...PACK },
    "book-4/data/words.json": { schema_version: 1, items: [{ word_id: "w1" }] },
  };
  await withHost(tree, datapacks, async () => {
    const [pack] = await localData.discover("g1");
    const loaded = await localData.loadDataset("g1", pack);
    assert.equal(loaded.dataset.items[0].word_id, "w1");
    assert.equal(
      loaded.meta.media_base,
      "ext://u1.vocab4k-ai/__localdata/g1/book-4/",
    );
    assert.equal(loaded.meta.dataset_id, "vocab4k-book-4");
    // Cards carry where a saved image belongs: the grant and the pack inside it.
    assert.equal(loaded.meta.grant_id, "g1");
    assert.equal(loaded.meta.pack_rel, "book-4");
  });
});

test("a datapack without dataset_id or with an escaping data_file is rejected", async () => {
  const tree = { "": [{ name: "datapack.json", type: "file" }] };
  await withHost(tree, { "datapack.json": { title: "no id" } }, async () => {
    await assert.rejects(localData.discover("g1"), (err) => err.code === "INVALID_PACK");
  });
  await withHost(
    tree,
    { "datapack.json": { ...PACK, data_file: "../../secret.json" } },
    async () => {
      await assert.rejects(localData.discover("g1"), (err) => err.code === "INVALID_PACK");
    },
  );
});

test("the chosen grant is remembered and a chosen folder replaces it", async () => {
  await withHost({ "": [] }, {}, async () => {
    assert.equal(localData.savedGrantId(), "");
    const grant = await localData.chooseFolder();
    assert.equal(grant.grant_id, "g2");
    assert.equal(localData.savedGrantId(), "g2");
  });
});
