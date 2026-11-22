/* Unit tests for the continuous word/example audio queue.
 *
 * No browser and no host: a fake audio element and a fake media loader exercise the
 * queue's ordering, skip, stale-generation and control semantics.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const audioQueue = require("../ui/audio_queue.js");

class FakeAudio {
  constructor() {
    this.listeners = new Map();
    this.dataset = {};
    this.src = "";
    this.currentTime = 0;
    this.duration = 10;
    this.paused = true;
    this.playCalls = [];
    this.failNextPlay = null;
  }

  addEventListener(name, handler) {
    const list = this.listeners.get(name) || [];
    list.push(handler);
    this.listeners.set(name, list);
  }

  removeEventListener(name, handler) {
    const list = this.listeners.get(name) || [];
    this.listeners.set(name, list.filter((item) => item !== handler));
  }

  dispatch(name) {
    for (const handler of this.listeners.get(name) || []) handler({ type: name });
  }

  load() {}

  async play() {
    this.playCalls.push(this.src);
    if (this.failNextPlay) {
      const error = this.failNextPlay;
      this.failNextPlay = null;
      throw error;
    }
    this.paused = false;
    this.dispatch("play");
  }

  pause() {
    this.paused = true;
  }
}

function word(key, options = {}) {
  return Object.assign({ _key: key, word: key }, options);
}

function makeMedia(options = {}) {
  const failing = new Set(options.failing || []);
  const alwaysFailing = new Set(options.alwaysFailing || []);
  return {
    loads: [],
    invalidated: [],
    async loadAudio(audio, path, force) {
      this.loads.push({ path, force: Boolean(force) });
      if (alwaysFailing.has(path)) throw new Error("unavailable");
      if (failing.has(path) && !force) {
        failing.delete(path);
        throw new Error("stale token");
      }
      audio.dataset.assetPath = path;
      audio.src = path;
      audio.load();
    },
    invalidate(path) {
      this.invalidated.push(path);
    },
  };
}

function makeController(words, startKey, mediaOptions) {
  const audio = new FakeAudio();
  const media = makeMedia(mediaOptions);
  const snapshots = [];
  const errors = [];
  const controller = audioQueue.create({
    audio,
    media,
    resolvePath: (item, type) => (type === "example" ? item.audioExample || null : item.audioWord || null),
    onUpdate: (snapshot) => snapshots.push(snapshot),
    onError: (message) => errors.push(message),
  });
  controller.setWords(words, startKey, {});
  return { audio, media, controller, snapshots, errors };
}

async function settle() {
  for (let index = 0; index < 8; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

test("starts at the selected word and reports its position", async () => {
  const a = word("a", { audioWord: "a.mp3", audioExample: "a-ex.mp3" });
  const b = word("b", { audioWord: "b.mp3", audioExample: "b-ex.mp3" });
  const { audio, controller } = makeController([a, b], "b");
  controller.play();
  await settle();
  assert.equal(audio.src, "b.mp3");
  assert.equal(controller.snapshot().type, "word");
  assert.equal(controller.snapshot().position, "2 / 2");
  assert.equal(controller.snapshot().status, "playing");
});

test("plays word then example then the next word, and stops at the end", async () => {
  const a = word("a", { audioWord: "a.mp3", audioExample: "a-ex.mp3" });
  const b = word("b", { audioWord: "b.mp3", audioExample: "b-ex.mp3" });
  const { audio, controller } = makeController([a, b], "a");
  controller.play();
  await settle();
  assert.equal(audio.src, "a.mp3");

  audio.dispatch("ended");
  await settle();
  assert.equal(audio.src, "a-ex.mp3");
  assert.equal(controller.snapshot().type, "example");
  assert.equal(controller.snapshot().index, 0);

  audio.dispatch("ended");
  await settle();
  assert.equal(audio.src, "b.mp3");
  assert.equal(controller.snapshot().type, "word");
  assert.equal(controller.snapshot().index, 1);

  audio.dispatch("ended");
  await settle();
  assert.equal(audio.src, "b-ex.mp3");
  audio.dispatch("ended");
  await settle();
  assert.equal(controller.snapshot().status, "stopped");
  assert.equal(controller.snapshot().index, 1);
  assert.equal(controller.snapshot().type, "word");
});

test("missing word audio skips to the example without breaking the queue", async () => {
  const a = word("a", { audioExample: "a-ex.mp3" });
  const b = word("b", { audioWord: "b.mp3" });
  const { audio, controller } = makeController([a, b], "a");
  controller.play();
  await settle();
  assert.equal(audio.src, "a-ex.mp3");
  assert.equal(controller.snapshot().type, "example");

  audio.dispatch("ended");
  await settle();
  assert.equal(audio.src, "b.mp3");
  assert.equal(controller.snapshot().index, 1);
});

test("a failed clip is retried once and then skipped", async () => {
  const a = word("a", { audioWord: "a.mp3" });
  const b = word("b", { audioWord: "b.mp3" });
  const { audio, media, controller } = makeController([a, b], "a", { alwaysFailing: ["a.mp3"] });
  controller.play();
  await settle();
  assert.equal(audio.src, "b.mp3");
  assert.equal(controller.snapshot().index, 1);
  const aLoads = media.loads.filter((entry) => entry.path === "a.mp3");
  assert.equal(aLoads.length, 2);
  assert.equal(aLoads[0].force, false);
  assert.equal(aLoads[1].force, true);
  assert.deepEqual(media.invalidated, ["a.mp3"]);
});

test("pause and resume act on the current clip", async () => {
  const a = word("a", { audioWord: "a.mp3", audioExample: "a-ex.mp3" });
  const { audio, controller } = makeController([a], "a");
  controller.play();
  await settle();
  audio.currentTime = 3;
  controller.pause();
  assert.equal(controller.snapshot().status, "paused");
  assert.equal(controller.snapshot().type, "word");

  const calls = audio.playCalls.length;
  controller.resume();
  await settle();
  assert.equal(controller.snapshot().status, "playing");
  assert.equal(audio.src, "a.mp3");
  assert.equal(audio.playCalls.length, calls + 1);
});

test("stop keeps the word position and play restarts that word", async () => {
  const a = word("a", { audioWord: "a.mp3", audioExample: "a-ex.mp3" });
  const b = word("b", { audioWord: "b.mp3", audioExample: "b-ex.mp3" });
  const { audio, controller } = makeController([a, b], "b");
  controller.play();
  await settle();
  audio.dispatch("ended");
  await settle();
  assert.equal(controller.snapshot().type, "example");

  controller.stop();
  assert.equal(controller.snapshot().status, "stopped");
  assert.equal(controller.snapshot().type, "word");
  assert.equal(controller.snapshot().index, 1);

  controller.play();
  await settle();
  assert.equal(audio.src, "b.mp3");
  assert.equal(controller.snapshot().index, 1);
});

test("previous and next move by word while playing", async () => {
  const a = word("a", { audioWord: "a.mp3" });
  const b = word("b", { audioWord: "b.mp3" });
  const c = word("c", { audioWord: "c.mp3" });
  const { audio, controller } = makeController([a, b, c], "b");
  controller.play();
  await settle();

  controller.next();
  await settle();
  assert.equal(audio.src, "c.mp3");
  assert.equal(controller.snapshot().index, 2);
  assert.equal(controller.snapshot().type, "word");

  controller.previous();
  await settle();
  assert.equal(audio.src, "b.mp3");
  assert.equal(controller.snapshot().index, 1);
  assert.equal(controller.snapshot().type, "word");
});

test("auto preview plays only the word clip and never advances", async () => {
  const a = word("a", { audioWord: "a.mp3", audioExample: "a-ex.mp3" });
  const b = word("b", { audioWord: "b.mp3" });
  const { audio, controller } = makeController([a, b], "a");
  controller.previewCurrentWord();
  await settle();
  assert.equal(audio.src, "a.mp3");
  assert.equal(controller.snapshot().status, "preview");
  assert.equal(controller.snapshot().previewing, true);

  audio.dispatch("ended");
  await settle();
  assert.equal(controller.snapshot().status, "stopped");
  assert.equal(controller.snapshot().index, 0);
  assert.equal(audio.src, "a.mp3");
});

test("a preview with no word audio does nothing", async () => {
  const a = word("a", { audioExample: "a-ex.mp3" });
  const { audio, controller } = makeController([a], "a");
  controller.previewCurrentWord();
  await settle();
  assert.equal(audio.src, "");
  assert.equal(controller.snapshot().status, "stopped");
});

test("a stale ended event after stop cannot advance the queue", async () => {
  const a = word("a", { audioWord: "a.mp3", audioExample: "a-ex.mp3" });
  const b = word("b", { audioWord: "b.mp3" });
  const { audio, controller } = makeController([a, b], "a");
  controller.play();
  await settle();
  controller.stop();
  audio.dispatch("ended");
  await settle();
  assert.equal(controller.snapshot().status, "stopped");
  assert.equal(controller.snapshot().index, 0);
  assert.equal(controller.snapshot().type, "word");
});

test("re-syncing the same queue and word does not restart playback", async () => {
  const a = word("a", { audioWord: "a.mp3" });
  const b = word("b", { audioWord: "b.mp3" });
  const { audio, controller } = makeController([a, b], "a");
  controller.play();
  await settle();
  const calls = audio.playCalls.length;
  controller.setWords([a, b], "a", {});
  await settle();
  assert.equal(audio.playCalls.length, calls);
  assert.equal(controller.snapshot().status, "playing");
  assert.equal(controller.snapshot().index, 0);
});

test("switching queues invalidates an in-flight clip", async () => {
  const a = word("a", { audioWord: "a.mp3" });
  const b = word("b", { audioWord: "b.mp3" });
  const { audio, controller } = makeController([a], "a");
  controller.play();
  await settle();
  controller.setWords([b], "b", {});
  controller.play();
  await settle();
  assert.equal(audio.src, "b.mp3");
  audio.dispatch("ended");
  await settle();
  assert.equal(controller.snapshot().status, "stopped");
  assert.equal(controller.snapshot().index, 0);
});
