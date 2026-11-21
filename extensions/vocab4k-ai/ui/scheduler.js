/* SM-2 review scheduler — pure, deterministic, versioned.
 *
 * The host never schedules reviews. This module is the whole algorithm: it takes the
 * previous state (or nothing) plus one grade and returns the next state. Persistence
 * and queue construction live in store.js; this file has no I/O.
 *
 * Grades: again = 1, hard = 3, good = 4, easy = 5 (SM-2 quality scale).
 * Algorithm version changes whenever the transition rules change; stored rows keep
 * the version that produced them.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.VocabScheduler = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var ALGORITHM_VERSION = "sm2-vocab4k-1";
  var MIN_EASE = 1.3;
  var AGAIN_MINUTES = 10;
  var MASTERED_DAYS = 21;
  var DAY_MS = 86400000;
  var GRADES = { again: 1, hard: 3, good: 4, easy: 5 };

  function round(value, places) {
    var factor = Math.pow(10, places);
    return Math.round(value * factor) / factor;
  }

  function numberOr(value, fallback) {
    var parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  function clamp(value, low, high) {
    return Math.min(high, Math.max(low, value));
  }

  function validTime(value) {
    var parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  function iso(ms) {
    return new Date(ms).toISOString();
  }

  function freshState(nowMs) {
    return {
      status: "new",
      ease: 2.5,
      interval_days: 0,
      repetitions: 0,
      lapses: 0,
      due_at: iso(nowMs),
      last_review_at: null,
      last_grade: null,
      algorithm_version: ALGORITHM_VERSION,
      total_reviews: 0,
      correct_reviews: 0,
    };
  }

  /** Coerce a stored row (possibly from an older or damaged build) into a usable state. */
  function normalizeState(raw, nowMs) {
    var now = Number.isFinite(nowMs) ? nowMs : Date.now();
    if (!raw || typeof raw !== "object") return freshState(now);
    var total = Math.max(0, Math.floor(numberOr(raw.total_reviews, 0)));
    var interval = Math.max(0, numberOr(raw.interval_days, 0));
    var due = validTime(raw.due_at);
    var lastGrade = Number(raw.last_grade);
    if ([1, 3, 4, 5].indexOf(lastGrade) < 0) lastGrade = null;
    return {
      status: typeof raw.status === "string" && raw.status ? raw.status : "new",
      ease: round(clamp(numberOr(raw.ease, 2.5), MIN_EASE, 5), 2),
      interval_days: round(interval, 3),
      repetitions: Math.max(0, Math.floor(numberOr(raw.repetitions, 0))),
      lapses: Math.max(0, Math.floor(numberOr(raw.lapses, 0))),
      due_at: due === null ? iso(now) : iso(due),
      last_review_at: validTime(raw.last_review_at) === null ? null : iso(validTime(raw.last_review_at)),
      last_grade: lastGrade,
      algorithm_version: typeof raw.algorithm_version === "string" && raw.algorithm_version
        ? raw.algorithm_version : ALGORITHM_VERSION,
      total_reviews: total,
      correct_reviews: clamp(Math.floor(numberOr(raw.correct_reviews, 0)), 0, total),
    };
  }

  function isDue(state, nowMs) {
    var now = Number.isFinite(nowMs) ? nowMs : Date.now();
    var due = validTime(state && state.due_at);
    return due === null || due <= now;
  }

  function isMastered(state) {
    return Boolean(state) && numberOr(state.interval_days, 0) >= MASTERED_DAYS;
  }

  function statusFor(gradeKey, repetitions, intervalDays) {
    if (gradeKey === "again") return "relearning";
    if (intervalDays >= MASTERED_DAYS) return "mastered";
    if (repetitions <= 2) return "learning";
    return "review";
  }

  /**
   * Apply one grade.
   *
   * @param {object|null} rawState previous stored value, or null for a new word
   * @param {"again"|"hard"|"good"|"easy"} gradeKey
   * @param {number} nowMs review time, epoch milliseconds
   * @returns {object} the next state (scheduling fields only)
   */
  function schedule(rawState, gradeKey, nowMs) {
    if (!Object.prototype.hasOwnProperty.call(GRADES, gradeKey)) {
      throw new RangeError("unknown grade: " + String(gradeKey));
    }
    var now = Number.isFinite(nowMs) ? nowMs : Date.now();
    var state = normalizeState(rawState, now);
    var ease = state.ease;
    var repetitions = state.repetitions;
    var previousInterval = state.interval_days;
    var lapses = state.lapses;
    var interval;

    if (gradeKey === "again") {
      ease = Math.max(MIN_EASE, ease - 0.2);
      repetitions = 0;
      lapses += 1;
      interval = AGAIN_MINUTES / 1440;
    } else {
      repetitions += 1;
      if (gradeKey === "hard") {
        ease = Math.max(MIN_EASE, ease - 0.14);
        interval = repetitions === 1 ? 1 : Math.max(previousInterval * 1.2, previousInterval + 1);
      } else if (gradeKey === "good") {
        if (repetitions === 1) interval = 1;
        else if (repetitions === 2) interval = 6;
        else interval = Math.max(previousInterval * ease, previousInterval + 1);
      } else {
        ease = ease + 0.1;
        if (repetitions === 1) interval = 2;
        else if (repetitions === 2) interval = 8;
        else interval = Math.max(previousInterval * ease * 1.3, previousInterval + 1);
      }
    }

    interval = round(interval, 3);
    var dueAt = now + interval * DAY_MS;
    return {
      status: statusFor(gradeKey, repetitions, interval),
      ease: round(ease, 2),
      interval_days: interval,
      repetitions: repetitions,
      lapses: lapses,
      due_at: iso(dueAt),
      last_review_at: iso(now),
      last_grade: GRADES[gradeKey],
      algorithm_version: ALGORITHM_VERSION,
      total_reviews: state.total_reviews + 1,
      correct_reviews: state.correct_reviews + (GRADES[gradeKey] >= 3 ? 1 : 0),
    };
  }

  function describeInterval(days) {
    var value = numberOr(days, 0);
    if (value <= 0) return "now";
    if (value < 1) return Math.round(value * 1440) + " min";
    if (value < 30) return round(value, 1) + " d";
    if (value < 365) return round(value / 30, 1) + " mo";
    return round(value / 365, 1) + " y";
  }

  return {
    ALGORITHM_VERSION: ALGORITHM_VERSION,
    GRADES: GRADES,
    MIN_EASE: MIN_EASE,
    AGAIN_MINUTES: AGAIN_MINUTES,
    MASTERED_DAYS: MASTERED_DAYS,
    freshState: freshState,
    normalizeState: normalizeState,
    isDue: isDue,
    isMastered: isMastered,
    schedule: schedule,
    describeInterval: describeInterval,
  };
});
