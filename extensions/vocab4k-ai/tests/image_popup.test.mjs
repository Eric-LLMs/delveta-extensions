import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const popup = require("../ui/image_popup.js");

const JPEG = "data:image/jpeg;base64,/9j/4AAQ";

test("normalizes a word and accepts a word object", () => {
  assert.equal(popup.query("  agree  "), "agree");
  assert.equal(popup.query({ word: " take off " }), "take off");
  assert.equal(popup.query(null), "");
});

test("reads the card's example sentence for the host search", () => {
  assert.equal(popup.exampleOf({ word: "arise", example: "  Problems arise. " }), "Problems arise.");
  assert.equal(popup.exampleOf("arise"), "");
  assert.equal(popup.exampleOf({ word: "arise" }), "");
  assert.equal(popup.exampleOf({ example: 42 }), "");
  assert.equal(popup.exampleOf(null), "");
});

test("accepts only bounded image data URLs", () => {
  const result = popup.images({
    images: [
      { mime: "image/jpeg", data_url: JPEG, source_url: "https://example.com/a.jpg" },
      { mime: "image/png", data_url: "data:image/png;base64,iVBORw0KGgo=" },
      { mime: "image/jpeg", data_url: "https://example.com/remote.jpg" },
      { mime: "image/jpeg", data_url: "data:text/html;base64,PGgxPmhpPC9oMT4=" },
      { mime: "image/png", data_url: JPEG },
      { mime: "image/jpeg" },
    ],
  });
  assert.deepEqual(result, [
    {
      dataUrl: JPEG,
      mime: "image/jpeg",
      sourceUrl: "https://example.com/a.jpg",
    },
    {
      dataUrl: "data:image/png;base64,iVBORw0KGgo=",
      mime: "image/png",
      sourceUrl: "",
    },
  ]);
});

test("caps the popup at three images", () => {
  const result = popup.images({
    images: Array.from({ length: 6 }, () => ({
      mime: "image/jpeg",
      data_url: JPEG,
    })),
  });
  assert.equal(result.length, 3);
  assert.equal(popup.MAX_IMAGES, 3);
});

test("open is inert without a DOM", async () => {
  assert.equal(await popup.open("agree"), null);
});

test("temporary pictures are cached per word and cleared together", () => {
  const first = popup.cacheFor("Agreement");
  assert.equal(first, popup.cacheFor("  agreement  "), "case and spacing share one word");
  assert.notEqual(first, popup.cacheFor("blacksmith"));
  first.items.push({ dataUrl: "data:image/png;base64,AA" });
  assert.equal(popup.cacheFor("agreement").items.length, 1);
  popup.resetCaches();
  assert.equal(popup.cacheFor("agreement").items.length, 0);
});

test("the cache key reads a word object, not its string form", () => {
  const plain = popup.cacheFor("agree");
  assert.equal(plain, popup.cacheFor({ word: "agree" }));
  assert.notEqual(plain, popup.cacheFor({ word: "blacksmith" }));
  popup.resetCaches();
});

test("a fetch that fills the temporary cache keeps pictures beyond the grid", () => {
  const result = popup.images({
    images: Array.from({ length: 6 }, () => ({ mime: "image/jpeg", data_url: JPEG })),
  }, 6);
  assert.equal(result.length, 6);
  assert.equal(popup.images({ images: Array.from({ length: 6 }, () => ({ mime: "image/jpeg", data_url: JPEG })) }).length, 3);
});
