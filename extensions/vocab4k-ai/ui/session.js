/* Review session cursor — one grade per word per pass.
 *
 * A queue is rebuilt from persisted due rows on every page load, so a refresh cannot
 * resurrect a card that was already graded: the store moved its due date into the
 * future and the new query will not return it. This module adds the in-memory guard
 * that stops a double click from scheduling the same word twice before the row is
 * written.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./scheduler.js"));
  } else {
    root.VocabSession = factory(root.VocabScheduler);
  }
})(typeof self !== "undefined" ? self : this, function (scheduler) {
  "use strict";

  function create(wordIds) {
    var queue = (wordIds || []).slice();
    return { queue: queue, cursor: 0, graded: new Set() };
  }

  function current(session) {
    if (!session || session.cursor >= session.queue.length) return null;
    return session.queue[session.cursor];
  }

  function remaining(session) {
    if (!session) return 0;
    return Math.max(0, session.queue.length - session.cursor);
  }

  function advance(session) {
    if (session) session.cursor += 1;
    return current(session);
  }

  /**
   * Grade the word the cursor is on. Returns ``{applied: false, reason}`` when the
   * caller is out of order or has already graded this word in the current pass.
   */
  function applyGrade(session, wordId, state, gradeKey, nowMs) {
    if (!session) return { applied: false, reason: "no_session" };
    if (current(session) !== wordId) return { applied: false, reason: "not_current" };
    if (session.graded.has(wordId)) return { applied: false, reason: "already_graded" };
    var next = scheduler.schedule(state, gradeKey, nowMs);
    session.graded.add(wordId);
    return { applied: true, state: next };
  }

  return {
    create: create,
    current: current,
    remaining: remaining,
    advance: advance,
    applyGrade: applyGrade,
  };
});
