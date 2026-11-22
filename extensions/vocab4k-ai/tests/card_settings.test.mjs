import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const settings = require("../ui/card_settings.js");

test("defaults hide saved images and show text", () => {
  assert.deepEqual(settings.normalize(null), {
    word_visibility: "show",
    example_visibility: "show",
    chinese_visibility: "show",
    image_visibility: "hide",
  });
});

test("unknown visibility values fall back to the default", () => {
  assert.deepEqual(settings.normalize({
    word_visibility: "yes",
    example_visibility: 0,
    chinese_visibility: "no",
    image_visibility: "maybe",
  }), {
    word_visibility: "show",
    example_visibility: "show",
    chinese_visibility: "show",
    image_visibility: "hide",
  });
});

test("image visibility is independent of the text settings", () => {
  assert.deepEqual(settings.normalize({
    word_visibility: "hide",
    example_visibility: "hide",
    chinese_visibility: "hide",
    image_visibility: "show",
  }), {
    word_visibility: "hide",
    example_visibility: "hide",
    chinese_visibility: "hide",
    image_visibility: "show",
  });
});

test("English masking uses word boundaries and is case-insensitive", () => {
  const masked = settings.maskSentence("Because because becauses because.", "because");
  assert.equal(masked, "••• ••• becauses •••.");
});

test("English masking does not require whitespace boundaries", () => {
  const masked = settings.maskSentence("(because) because's", "because");
  assert.equal(masked, "(•••) •••'s");
});

test("Chinese masking uses exact substring matching", () => {
  assert.equal(settings.maskSentence("因为所以，因为如此", "因为"), "•••所以，•••如此");
});

test("a missing target leaves the text alone", () => {
  assert.equal(settings.maskSentence("hello", ""), "hello");
  assert.equal(settings.maskSentence("", "because"), "");
});

test("mask output is fixed length and does not contain the target", () => {
  const masked = settings.maskSentence("because", "because");
  assert.equal(masked, settings.MASK);
  assert.equal(masked.includes("because"), false);
});

test("splits English matches on word boundaries, case-insensitively", () => {
  assert.deepEqual(settings.splitMatches("Because because becauses.", "because"), [
    { text: "Because", hit: true },
    { text: " ", hit: false },
    { text: "because", hit: true },
    { text: " becauses.", hit: false },
  ]);
});

test("splits every Chinese occurrence", () => {
  assert.deepEqual(settings.splitMatches("因为如此，因为", "因为"), [
    { text: "因为", hit: true },
    { text: "如此，", hit: false },
    { text: "因为", hit: true },
  ]);
});

test("a sentence without the target is one plain segment", () => {
  assert.deepEqual(settings.splitMatches("hello", "because"), [
    { text: "hello", hit: false },
  ]);
  assert.deepEqual(settings.splitMatches("", "because"), [{ text: "", hit: false }]);
});
