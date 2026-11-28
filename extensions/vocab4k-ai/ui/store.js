/* Progress persistence over delveta.storage.
 *
 * Three collections, all per-owner and per-extension by construction:
 *   progress          one row per (dataset, word), keyed by "<dataset_id>::<word_id>"
 *   review_log        append-only grade history
 *   progress_summary  one aggregate row per dataset, keyed by dataset_id
 *
 * The dataset id is the stable logical identity of a mounted dataset: the packaged
 * demo uses "package:default", and every imported Book Data Pack uses the id declared
 * in its datapack.json (for example "vocab4k-book-1"). The host-generated pack_id is
 * deliberately not part of a progress key, so deleting a pack and importing the same
 * logical dataset again relinks the learner's records.
 *
 * The review algorithm lives in scheduler.js. This file only reads, writes and keeps
 * the aggregate honest; it never trusts a cached count when it can rebuild one.
 */
(function (root) {
  "use strict";

  var LIMIT = 200;
  var MASTERED_DAYS = 21;
  var summaryDirty = false;
  var logCounter = 0;
  var pending = new Set();

  function iso(ms) {
    return new Date(ms).toISOString();
  }

  function num(value) {
    var parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function keyFor(datasetId, wordId) {
    return datasetId + "::" + wordId;
  }

  // A word with no progress row stays absent until it is graded; remembering the miss
  // keeps card repaints from re-issuing the same 404 on every render.
  var absentProgress = new Set();

  async function getProgress(datasetId, wordId) {
    var key = keyFor(datasetId, wordId);
    if (absentProgress.has(key)) return null;
    var row = await delveta.storage.get("progress", key);
    if (row) absentProgress.delete(key);
    else absentProgress.add(key);
    return row;
  }

  async function queryPage(collection, options) {
    return delveta.storage.query(collection, options || {});
  }

  async function queryAll(datasetId) {
    var rows = [];
    var offset = 0;
    var filter = datasetId ? { field: "dataset_id", op: "eq", value: datasetId } : null;
    while (true) {
      var page = await queryPage("progress", {
        filter: filter,
        limit: LIMIT,
        offset: offset,
        order: { field: "word_id", direction: "asc" },
      });
      var items = page.items || [];
      rows = rows.concat(items);
      if (items.length < LIMIT) break;
      offset += LIMIT;
    }
    return rows;
  }

  async function queryDue(datasetId, nowMs) {
    var dueFilter = { field: "due_at", op: "lte", value: iso(nowMs) };
    var filter = datasetId
      ? { and: [dueFilter, { field: "dataset_id", op: "eq", value: datasetId }] }
      : dueFilter;
    var rows = [];
    var offset = 0;
    while (true) {
      var page = await queryPage("progress", {
        filter: filter,
        order: { field: "due_at", direction: "asc" },
        limit: LIMIT,
        offset: offset,
      });
      var items = page.items || [];
      rows = rows.concat(items);
      if (items.length < LIMIT) break;
      offset += LIMIT;
    }
    return rows;
  }

  function inSource(row, source) {
    if (!source || !source.keys) return true;
    var value = row.value || {};
    return source.keys.has(value.word_id);
  }

  function buildSummary(rows, source, nowMs) {
    var learned = 0;
    var mastered = 0;
    var due = 0;
    var reviews = 0;
    rows.forEach(function (row) {
      if (!inSource(row, source)) return;
      var value = row.value || {};
      if (num(value.total_reviews) > 0) learned += 1;
      if (num(value.interval_days) >= MASTERED_DAYS) mastered += 1;
      var dueAt = Date.parse(value.due_at);
      if (!Number.isFinite(dueAt) || dueAt <= nowMs) due += 1;
      reviews += num(value.total_reviews);
    });
    return {
      summary_id: source.dataset_id,
      dataset_id: source.dataset_id,
      title: source.title,
      word_count: source.word_count,
      learned_count: Math.min(learned, source.word_count),
      due_count: due,
      mastered_count: Math.min(mastered, source.word_count),
      total_reviews: reviews,
      dataset_version: source.dataset_version,
      algorithm_version: VocabScheduler.ALGORITHM_VERSION,
      last_updated: iso(nowMs),
    };
  }

  async function readSummary(datasetId) {
    return delveta.storage.get("progress_summary", datasetId);
  }

  async function writeSummary(value, version) {
    return delveta.storage.put("progress_summary", value.summary_id, value, version);
  }

  /** Return a summary consistent with the mounted source, rebuilding when stale. */
  async function ensureSummary(source, nowMs) {
    var row = await readSummary(source.dataset_id);
    var value = row && row.value;
    if (
      value &&
      value.dataset_version === source.dataset_version &&
      value.title === source.title &&
      num(value.word_count) === source.word_count
    ) {
      return row;
    }
    var rows = await queryAll(source.dataset_id);
    var rebuilt = buildSummary(rows, source, nowMs);
    var saved = await writeSummary(rebuilt, row ? row.row_version : null);
    summaryDirty = false;
    return saved;
  }

  async function rebuildSummary(source, nowMs) {
    var row = await readSummary(source.dataset_id);
    var rows = await queryAll(source.dataset_id);
    var rebuilt = buildSummary(rows, source, nowMs);
    var saved = await writeSummary(rebuilt, row ? row.row_version : null);
    summaryDirty = false;
    return saved;
  }

  /** Re-count due rows only; learned/mastered counters are not time-dependent. */
  async function refreshDueCount(source, nowMs) {
    var row = await readSummary(source.dataset_id);
    if (!row || !row.value) {
      return ensureSummary(source, nowMs);
    }
    var value = Object.assign({}, row.value);
    var dueRows = await queryDue(source.dataset_id, nowMs);
    value.due_count = dueRows.filter(function (item) { return inSource(item, source); }).length;
    value.last_updated = iso(nowMs);
    try {
      return await writeSummary(value, row.row_version);
    } catch (err) {
      summaryDirty = true;
      return row;
    }
  }

  async function updateSummaryAfterGrade(source, previous, next, nowMs) {
    var row = await readSummary(source.dataset_id);
    if (!row || !row.value) {
      summaryDirty = true;
      return null;
    }
    var value = Object.assign({}, row.value);
    var wasLearned = previous && num(previous.total_reviews) > 0;
    var wasMastered = previous && num(previous.interval_days) >= MASTERED_DAYS;
    var nowMastered = num(next.interval_days) >= MASTERED_DAYS;
    var wasDue = previous && (!Number.isFinite(Date.parse(previous.due_at)) || Date.parse(previous.due_at) <= nowMs);
    value.learned_count = Math.max(0, num(value.learned_count) + (wasLearned ? 0 : 1));
    value.mastered_count = Math.max(
      0,
      num(value.mastered_count) + (nowMastered ? 1 : 0) - (wasMastered ? 1 : 0)
    );
    value.due_count = Math.max(0, num(value.due_count) + (wasDue ? -1 : 0));
    value.total_reviews = num(value.total_reviews) + 1;
    value.last_updated = iso(nowMs);
    value.algorithm_version = VocabScheduler.ALGORITHM_VERSION;
    try {
      return await writeSummary(value, row.row_version);
    } catch (err) {
      // A concurrent tab changed the aggregate. The next Progress view rebuilds it.
      summaryDirty = true;
      return null;
    }
  }

  async function gradeWord(source, word, gradeKey, nowMs) {
    var key = keyFor(source.dataset_id, word.word_id);
    if (pending.has(key)) {
      throw new Error("ALREADY_GRADING");
    }
    pending.add(key);
    try {
      var existing = await delveta.storage.get("progress", key);
      var previous = existing ? existing.value : null;
      var next = VocabScheduler.schedule(previous, gradeKey, nowMs);
      var value = Object.assign({}, next, {
        word_id: word.word_id,
        dataset_id: source.dataset_id,
        word: word.word,
        book: word.book,
        unit_key: word.unit_key,
        updated_at: iso(nowMs),
      });
      var saved = await delveta.storage.put(
        "progress",
        key,
        value,
        existing ? existing.row_version : null
      );
      absentProgress.delete(key);

      logCounter += 1;
      var logKey = key + ":" + nowMs + ":" + logCounter;
      var log = {
        entry_id: logKey,
        word_id: word.word_id,
        dataset_id: source.dataset_id,
        grade: next.last_grade,
        reviewed_at: next.last_review_at,
        prev_interval_days: previous ? num(previous.interval_days) : 0,
        next_interval_days: next.interval_days,
        ease_before: previous ? num(previous.ease) : VocabScheduler.MIN_EASE + 1.2,
        ease_after: next.ease,
        due_before: previous ? previous.due_at : null,
        due_after: next.due_at,
        algorithm_version: next.algorithm_version,
      };
      var logError = null;
      try {
        await delveta.storage.put("review_log", logKey, log, null);
      } catch (err) {
        logError = err.message || String(err);
      }
      await updateSummaryAfterGrade(source, previous, next, nowMs);
      return { row: saved, next: next, log: log, logError: logError };
    } finally {
      pending.delete(key);
    }
  }

  function isSummaryDirty() {
    return summaryDirty;
  }

  root.VocabStore = {
    keyFor: keyFor,
    getProgress: getProgress,
    queryAll: queryAll,
    queryDue: queryDue,
    readSummary: readSummary,
    ensureSummary: ensureSummary,
    rebuildSummary: rebuildSummary,
    refreshDueCount: refreshDueCount,
    gradeWord: gradeWord,
    isSummaryDirty: isSummaryDirty,
  };
})(window);
