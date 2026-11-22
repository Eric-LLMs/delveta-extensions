import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const googleImages = require("../ui/google_images.js");

test("builds a Google Images URL from the word", () => {
  assert.equal(
    googleImages.url("agree"),
    "https://www.google.com/search?tbm=isch&q=agree",
  );
});

test("trims the word and accepts a word object", () => {
  assert.equal(
    googleImages.url({ word: "  take off  " }),
    "https://www.google.com/search?tbm=isch&q=take%20off",
  );
});

test("encodes non-ASCII and punctuation", () => {
  assert.equal(
    googleImages.url("同意 & agree?"),
    "https://www.google.com/search?tbm=isch&q=%E5%90%8C%E6%84%8F%20%26%20agree%3F",
  );
});

test("an empty word still produces a valid search URL", () => {
  assert.equal(
    googleImages.url(""),
    "https://www.google.com/search?tbm=isch&q=",
  );
});

test("open is exposed for the card button", () => {
  assert.equal(typeof googleImages.open, "function");
});
