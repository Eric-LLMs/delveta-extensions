/* Targeted tests for the review algorithm and the per-pass grade guard.
 *
 * These are unit tests: no host, no storage. Real-machine persistence is covered by
 * the acceptance run in the host app.
 *
 * Run: node --test extensions/vocab4k-ai/tests/
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const scheduler = require("../ui/scheduler.js");
const session = require("../ui/session.js");

const NOW = Date.UTC(2026, 0, 1, 0, 0, 0);
const DAY = 86400000;

function daysBetween(isoA, isoB) {
  return (Date.parse(isoB) - Date.parse(isoA)) / DAY;
}

function grade(state, key) {
  return scheduler.schedule(state, key, NOW);
}

test("algorithm version is pinned", () => {
  assert.equal(scheduler.ALGORITHM_VERSION, "sm2-vocab4k-1");
  assert.equal(scheduler.MASTERED_DAYS, 21);
  assert.equal(scheduler.AGAIN_MINUTES, 10);
});

test("fresh state is new and due now", () => {
  const fresh = scheduler.freshState(NOW);
  assert.equal(fresh.status, "new");
  assert.equal(fresh.ease, 2.5);
  assert.equal(fresh.interval_days, 0);
  assert.equal(fresh.due_at, new Date(NOW).toISOString());
  assert.equal(scheduler.isDue(fresh, NOW), true);
  assert.equal(scheduler.isMastered(fresh), false);
});

test("first good grade schedules one day", () => {
  const next = grade(null, "good");
  assert.equal(next.repetitions, 1);
  assert.equal(next.interval_days, 1);
  assert.equal(next.ease, 2.5);
  assert.equal(next.total_reviews, 1);
  assert.equal(next.correct_reviews, 1);
  assert.equal(next.status, "learning");
  assert.equal(next.last_grade, 4);
  assert.equal(daysBetween(next.last_review_at, next.due_at), 1);
  assert.equal(scheduler.isDue(next, NOW), false);
  assert.equal(scheduler.isDue(next, NOW + DAY), true);
});

test("good progression uses 1, 6, then ease", () => {
  const first = grade(null, "good");
  const second = grade(first, "good");
  const third = grade(second, "good");
  assert.equal(second.interval_days, 6);
  assert.equal(third.interval_days, 15); // 6 * 2.5
  assert.equal(third.ease, 2.5);
  assert.equal(third.repetitions, 3);
  assert.equal(third.total_reviews, 3);
});

test("easy start uses two then eight days and raises ease", () => {
  const first = grade(null, "easy");
  const second = grade(first, "easy");
  assert.equal(first.interval_days, 2);
  assert.equal(first.ease, 2.6);
  assert.equal(second.interval_days, 8);
  assert.equal(second.ease, 2.7);
  assert.equal(second.repetitions, 2);
});

test("hard start schedules one day and lowers ease", () => {
  const first = grade(null, "hard");
  assert.equal(first.interval_days, 1);
  assert.equal(first.ease, 2.36);
  assert.equal(first.correct_reviews, 1);
});

test("again resets repetitions, counts a lapse and is due in ten minutes", () => {
  let state = grade(null, "good");
  state = grade(state, "good");
  const lapsed = grade(state, "again");
  assert.equal(lapsed.status, "relearning");
  assert.equal(lapsed.repetitions, 0);
  assert.equal(lapsed.lapses, 1);
  assert.equal(Math.round(lapsed.interval_days * 1440), 10);
  assert.equal(lapsed.ease, 2.3);
  assert.equal(lapsed.correct_reviews, 2); // again is not correct
  assert.equal(Math.round(daysBetween(lapsed.last_review_at, lapsed.due_at) * 1440), 10);
});

test("ease never falls below the floor", () => {
  let state = null;
  for (let index = 0; index < 20; index += 1) state = grade(state, "again");
  assert.equal(state.ease, 1.3);
  assert.equal(state.lapses, 20);
  assert.equal(state.repetitions, 0);
});

test("mastery is an interval threshold, not a counter", () => {
  let state = null;
  let graded = 0;
  while (!scheduler.isMastered(state) && graded < 10) {
    state = grade(state, "good");
    graded += 1;
  }
  assert.equal(state.interval_days >= 21, true);
  assert.equal(state.status, "mastered");
  assert.equal(graded, 4); // 1, 6, 15, 37.5
});

test("unknown grades are rejected", () => {
  assert.throws(() => grade(null, "perfect"), RangeError);
  assert.throws(() => grade(null, ""), RangeError);
  assert.throws(() => grade(null, null), RangeError);
});

test("normalizeState repairs malformed stored rows", () => {
  const repaired = scheduler.normalizeState({
    status: "",
    ease: "not-a-number",
    interval_days: -5,
    repetitions: -3,
    lapses: "x",
    due_at: "not a date",
    last_review_at: "also bad",
    last_grade: 2,
    total_reviews: 3.9,
    correct_reviews: 99,
    algorithm_version: "",
  }, NOW);
  assert.equal(repaired.status, "new");
  assert.equal(repaired.ease, 2.5);
  assert.equal(repaired.interval_days, 0);
  assert.equal(repaired.repetitions, 0);
  assert.equal(repaired.lapses, 0);
  assert.equal(repaired.due_at, new Date(NOW).toISOString());
  assert.equal(repaired.last_review_at, null);
  assert.equal(repaired.last_grade, null);
  assert.equal(repaired.total_reviews, 3);
  assert.equal(repaired.correct_reviews, 3);
  assert.equal(repaired.algorithm_version, "sm2-vocab4k-1");
});

test("out-of-range ease is clamped", () => {
  assert.equal(scheduler.normalizeState({ ease: 99 }, NOW).ease, 5);
  assert.equal(scheduler.normalizeState({ ease: 0.1 }, NOW).ease, 1.3);
});

test("scheduling is deterministic for the same input", () => {
  const raw = { ease: 2.2, interval_days: 14, repetitions: 3, total_reviews: 5 };
  const a = scheduler.schedule(raw, "good", NOW);
  const b = scheduler.schedule(raw, "good", NOW);
  assert.deepEqual(a, b);
});

test("a graded card leaves the due queue after refresh", () => {
  const next = grade(null, "good");
  assert.equal(scheduler.isDue(next, NOW), false);
  assert.equal(scheduler.isDue(next, NOW + DAY - 1), false);
  assert.equal(scheduler.isDue(next, NOW + DAY), true);
});

test("counters accumulate across grades", () => {
  let state = null;
  ["good", "good", "again", "hard", "easy"].forEach((key) => { state = grade(state, key); });
  assert.equal(state.total_reviews, 5);
  assert.equal(state.correct_reviews, 4);
  assert.equal(state.lapses, 1);
});

// ── session guard ───────────────────────────────────────────────────────────

test("session grades the cursor word once", () => {
  const run = session.create(["a", "b"]);
  assert.equal(session.current(run), "a");
  assert.equal(session.remaining(run), 2);

  const first = session.applyGrade(run, "a", null, "good", NOW);
  assert.equal(first.applied, true);
  assert.equal(first.state.interval_days, 1);

  const twice = session.applyGrade(run, "a", null, "easy", NOW);
  assert.deepEqual(twice, { applied: false, reason: "already_graded" });

  session.advance(run);
  assert.equal(session.current(run), "b");
  assert.equal(session.remaining(run), 1);

  const outOfOrder = session.applyGrade(run, "a", null, "good", NOW);
  assert.deepEqual(outOfOrder, { applied: false, reason: "not_current" });
});

test("session without a queue rejects grading", () => {
  assert.deepEqual(
    session.applyGrade(null, "a", null, "good", NOW),
    { applied: false, reason: "no_session" }
  );
  const empty = session.create([]);
  assert.equal(session.current(empty), null);
  assert.deepEqual(
    session.applyGrade(empty, "a", null, "good", NOW),
    { applied: false, reason: "not_current" }
  );
});

test("advancing past the end yields no current card", () => {
  const run = session.create(["a"]);
  session.applyGrade(run, "a", null, "good", NOW);
  assert.equal(session.advance(run), null);
  assert.equal(session.remaining(run), 0);
});
