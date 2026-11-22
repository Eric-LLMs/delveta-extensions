/* Pure view-model rules for the Favorites tab.
 *
 * A mark row is the stored shape of one word in `word_marks`
 * ({word_key, word, stars, tags, updated_at, ...}). These functions only read that
 * shape: filtering, sorting, grouping and the playback order are deterministic so
 * the UI does not need to encode them and tests can pin them.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.VocabFavoritesModel = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var UNTAGGED = "__untagged__";

  function starsOf(row) {
    var value = Number(row && row.stars);
    if (!Number.isFinite(value)) return 0;
    return Math.max(0, Math.min(5, Math.floor(value)));
  }

  function isFavorite(row) {
    return starsOf(row) >= 1;
  }

  function tagsOf(row) {
    return Array.isArray(row && row.tags) ? row.tags : [];
  }

  function wordText(row) {
    return String((row && row.word) || "");
  }

  function compareWord(a, b) {
    var left = wordText(a).toLowerCase();
    var right = wordText(b).toLowerCase();
    if (left !== right) return left < right ? -1 : 1;
    var rawLeft = wordText(a);
    var rawRight = wordText(b);
    if (rawLeft !== rawRight) return rawLeft < rawRight ? -1 : 1;
    return String(a.word_key || "").localeCompare(String(b.word_key || ""));
  }

  /** Filter favorites by an exact star value and/or one tag. Both may be combined. */
  function filterRows(rows, options) {
    var opts = options || {};
    var stars = Math.floor(Number(opts.stars) || 0);
    var tag = opts.tag ? String(opts.tag) : "";
    return (rows || []).filter(function (row) {
      if (!isFavorite(row)) return false;
      if (stars && starsOf(row) !== stars) return false;
      if (tag && tagsOf(row).indexOf(tag) < 0) return false;
      return true;
    });
  }

  function sortRows(rows, mode) {
    var list = (rows || []).slice();
    if (mode === "stars_asc") {
      list.sort(function (a, b) {
        return starsOf(a) - starsOf(b) || compareWord(a, b);
      });
    } else if (mode === "word") {
      list.sort(compareWord);
    } else {
      list.sort(function (a, b) {
        return starsOf(b) - starsOf(a) || compareWord(a, b);
      });
    }
    return list;
  }

  /** Groups 5..1 stars; empty buckets are omitted. */
  function groupByStars(rows) {
    var sorted = sortRows(rows, "stars_desc");
    var groups = [];
    for (var stars = 5; stars >= 1; stars -= 1) {
      var members = sorted.filter(function (row) {
        return starsOf(row) === stars;
      });
      if (!members.length) continue;
      groups.push({
        key: "stars:" + stars,
        label: stars + " star" + (stars === 1 ? "" : "s"),
        stars: stars,
        tag: null,
        rows: members,
      });
    }
    return groups;
  }

  /**
   * One group per tag, then an "Untagged" group. A word with several tags appears
   * in each of its groups; the view dedupes only when building the playback queue.
   */
  function groupByTags(rows, sort) {
    var sorted = sortRows(rows, sort || "stars_desc");
    var groups = tagNames(sorted).map(function (tag) {
      return {
        key: "tag:" + tag,
        label: tag,
        stars: null,
        tag: tag,
        rows: sorted.filter(function (row) {
          return tagsOf(row).indexOf(tag) >= 0;
        }),
      };
    }).filter(function (group) {
      return group.rows.length > 0;
    });
    var untagged = sorted.filter(function (row) {
      return tagsOf(row).length === 0;
    });
    if (untagged.length) {
      groups.push({
        key: UNTAGGED,
        label: "Untagged",
        stars: null,
        tag: null,
        rows: untagged,
      });
    }
    return groups;
  }

  function tagNames(rows) {
    var seen = Object.create(null);
    var names = [];
    (rows || []).forEach(function (row) {
      tagsOf(row).forEach(function (tag) {
        if (typeof tag !== "string" || !tag || seen[tag]) return;
        seen[tag] = true;
        names.push(tag);
      });
    });
    names.sort(function (a, b) {
      var left = a.toLowerCase();
      var right = b.toLowerCase();
      if (left !== right) return left < right ? -1 : 1;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    return names;
  }

  /** Unique words in the visual order of the groups (first occurrence wins). */
  function playbackRows(groups) {
    var seen = Object.create(null);
    var rows = [];
    (groups || []).forEach(function (group) {
      (group.rows || []).forEach(function (row) {
        var key = String(row.word_key || row.word || "");
        if (!key || seen[key]) return;
        seen[key] = true;
        rows.push(row);
      });
    });
    return rows;
  }

  function starString(value) {
    var stars = Math.max(0, Math.min(5, Math.floor(Number(value) || 0)));
    var out = "";
    for (var index = 1; index <= 5; index += 1) out += index <= stars ? "★" : "☆";
    return out;
  }

  return {
    UNTAGGED: UNTAGGED,
    starsOf: starsOf,
    isFavorite: isFavorite,
    tagsOf: tagsOf,
    filterRows: filterRows,
    sortRows: sortRows,
    groupByStars: groupByStars,
    groupByTags: groupByTags,
    tagNames: tagNames,
    playbackRows: playbackRows,
    starString: starString,
  };
});
