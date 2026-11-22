import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const model = require("../ui/favorites_model.js");

function row(word, stars, tags, key) {
  return { word_key: key || "ds::" + word, word, stars, tags: tags || [] };
}

const ROWS = [
  row("alpha", 5, ["exam"]),
  row("beta", 3, ["exam", "travel"]),
  row("gamma", 1, []),
  row("delta", 4, ["travel"]),
  row("epsilon", 3, ["exam"]),
];

test("favorites require at least one star", () => {
  assert.equal(model.isFavorite(row("zero", 0)), false);
  assert.equal(model.isFavorite(row("one", 1)), true);
  assert.equal(model.isFavorite({ word_key: "k", word: "noted", stars: 0, tags: ["exam"], note_md: "note" }), false);
  assert.deepEqual(model.filterRows(ROWS).map((r) => r.word),
    ["alpha", "beta", "gamma", "delta", "epsilon"]);
});

test("star and tag filters combine", () => {
  assert.deepEqual(
    model.filterRows(ROWS, { stars: 3 }).map((r) => r.word),
    ["beta", "epsilon"]
  );
  assert.deepEqual(
    model.filterRows(ROWS, { tag: "travel" }).map((r) => r.word),
    ["beta", "delta"]
  );
  assert.deepEqual(
    model.filterRows(ROWS, { stars: 3, tag: "exam" }).map((r) => r.word),
    ["beta", "epsilon"]
  );
  assert.deepEqual(model.filterRows(ROWS, { stars: 2 }).length, 0);
});

test("sort orders by stars with a word tiebreak, or by word", () => {
  assert.deepEqual(model.sortRows(ROWS, "stars_desc").map((r) => r.word),
    ["alpha", "delta", "beta", "epsilon", "gamma"]);
  assert.deepEqual(model.sortRows(ROWS, "stars_asc").map((r) => r.word),
    ["gamma", "beta", "epsilon", "delta", "alpha"]);
  assert.deepEqual(model.sortRows(ROWS, "word").map((r) => r.word),
    ["alpha", "beta", "delta", "epsilon", "gamma"]);
});

test("star groups are 5..1 and omit empty buckets", () => {
  const groups = model.groupByStars(ROWS);
  assert.deepEqual(groups.map((g) => g.stars), [5, 4, 3, 1]);
  assert.deepEqual(groups.map((g) => g.rows.map((r) => r.word)), [
    ["alpha"], ["delta"], ["beta", "epsilon"], ["gamma"],
  ]);
});

test("a multi-tag word appears in every tag group; untagged comes last", () => {
  const groups = model.groupByTags(ROWS, "stars_desc");
  assert.deepEqual(groups.map((g) => g.label), ["exam", "travel", "Untagged"]);
  assert.deepEqual(groups[0].rows.map((r) => r.word), ["alpha", "beta", "epsilon"]);
  assert.deepEqual(groups[1].rows.map((r) => r.word), ["delta", "beta"]);
  assert.deepEqual(groups[2].rows.map((r) => r.word), ["gamma"]);
});

test("tag names are unique and sorted", () => {
  assert.deepEqual(model.tagNames(ROWS), ["exam", "travel"]);
  assert.deepEqual(model.tagNames([]), []);
});

test("playback order dedupes repeated words and keeps the first occurrence", () => {
  const groups = model.groupByTags(ROWS, "stars_desc");
  assert.deepEqual(model.playbackRows(groups).map((r) => r.word),
    ["alpha", "beta", "epsilon", "delta", "gamma"]);
  assert.deepEqual(model.playbackRows([]), []);
});

test("starString draws filled and empty stars", () => {
  assert.equal(model.starString(0), "☆☆☆☆☆");
  assert.equal(model.starString(1), "★☆☆☆☆");
  assert.equal(model.starString(5), "★★★★★");
  assert.equal(model.starString(9), "★★★★★");
});
