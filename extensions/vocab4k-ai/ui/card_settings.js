/* Card visibility preferences, target-word masking and target-word segments.
 *
 * Visibility is stored as one per-user row in the extension's `settings` collection.
 * Word and example visibility are independent. The mask is deliberately fixed-length
 * and never contains the target word; it is applied to example sentences when the
 * word is hidden, and to the player label whenever word visibility is Hide. Image
 * visibility controls whether saved web images replace the packaged illustration on
 * a card; the image popup is not affected.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.VocabCardSettings = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var SETTING_ID = "card_visibility";
  var MASK = "•••";
  var DEFAULTS = {
    word_visibility: "show",
    example_visibility: "show",
    chinese_visibility: "show",
    image_visibility: "hide",
  };

  function normalize(raw) {
    var value = raw || {};
    return {
      word_visibility: value.word_visibility === "hide" ? "hide" : "show",
      example_visibility: value.example_visibility === "hide" ? "hide" : "show",
      chinese_visibility: value.chinese_visibility === "hide" ? "hide" : "show",
      image_visibility: value.image_visibility === "show" ? "show" : "hide",
    };
  }

  function isEnglishChar(char) {
    return /[A-Za-z0-9_]/.test(char);
  }

  function maskEnglish(text, target) {
    var lowerText = text.toLowerCase();
    var lowerTarget = target.toLowerCase();
    var out = "";
    var cursor = 0;
    while (cursor < text.length) {
      var found = lowerText.indexOf(lowerTarget, cursor);
      if (found < 0) {
        out += text.slice(cursor);
        break;
      }
      var before = found === 0 ? "" : text.charAt(found - 1);
      var after = text.charAt(found + target.length);
      var leftBoundary = !before || !isEnglishChar(before);
      var rightBoundary = !after || !isEnglishChar(after);
      out += text.slice(cursor, found);
      if (leftBoundary && rightBoundary) {
        out += MASK;
        cursor = found + target.length;
      } else {
        out += text.charAt(found);
        cursor = found + 1;
      }
    }
    return out;
  }

  /**
   * Mask the target word where it appears in an example. English occurrences use
   * word boundaries; Chinese occurrences use exact substring matching. Other
   * characters are left untouched.
   */
  function maskSentence(text, target) {
    if (!text || !target) return text || "";
    var result = String(text);
    if (/[A-Za-z0-9_]/.test(target)) result = maskEnglish(result, target);
    if (/[一-鿿]/.test(target)) result = result.split(target).join(MASK);
    return result;
  }

  function splitEnglish(text, target) {
    var segments = [];
    var lowerText = text.toLowerCase();
    var lowerTarget = target.toLowerCase();
    var cursor = 0;
    var plainStart = 0;
    while (cursor < text.length) {
      var found = lowerText.indexOf(lowerTarget, cursor);
      if (found < 0) break;
      var before = found === 0 ? "" : text.charAt(found - 1);
      var after = text.charAt(found + target.length);
      var leftBoundary = !before || !isEnglishChar(before);
      var rightBoundary = !after || !isEnglishChar(after);
      if (leftBoundary && rightBoundary) {
        if (found > plainStart) {
          segments.push({ text: text.slice(plainStart, found), hit: false });
        }
        segments.push({ text: text.slice(found, found + target.length), hit: true });
        cursor = found + target.length;
        plainStart = cursor;
      } else {
        cursor = found + 1;
      }
    }
    if (plainStart < text.length) {
      segments.push({ text: text.slice(plainStart), hit: false });
    }
    if (!segments.length) segments.push({ text: text, hit: false });
    return segments;
  }

  function splitExact(text, target) {
    var segments = [];
    var cursor = 0;
    while (cursor < text.length) {
      var found = text.indexOf(target, cursor);
      if (found < 0) break;
      if (found > cursor) segments.push({ text: text.slice(cursor, found), hit: false });
      segments.push({ text: text.slice(found, found + target.length), hit: true });
      cursor = found + target.length;
    }
    if (cursor < text.length) segments.push({ text: text.slice(cursor), hit: false });
    if (!segments.length) segments.push({ text: text, hit: false });
    return segments;
  }

  /**
   * Split an example into plain and target-word segments so a view can highlight
   * the target. Boundaries follow maskSentence: English words match case-insensitively
   * on word boundaries, Chinese matches exact substrings.
   */
  function splitMatches(text, target) {
    if (!text || !target) return [{ text: text || "", hit: false }];
    var source = String(text);
    if (/[A-Za-z0-9_]/.test(target)) return splitEnglish(source, target);
    if (/[一-鿿]/.test(target)) return splitExact(source, target);
    return [{ text: source, hit: false }];
  }

  async function load() {
    if (!window.delveta || !delveta.storage || !delveta.storage.get) return normalize(null);
    try {
      var row = await delveta.storage.get("settings", SETTING_ID);
      return normalize(row && row.value);
    } catch (err) {
      return normalize(null);
    }
  }

  async function save(settings, nowMs) {
    if (!window.delveta || !delveta.storage || !delveta.storage.put) {
      throw new Error("Storage is not available.");
    }
    var value = normalize(settings);
    var row = await delveta.storage.get("settings", SETTING_ID);
    var payload = {
      setting_id: SETTING_ID,
      word_visibility: value.word_visibility,
      example_visibility: value.example_visibility,
      chinese_visibility: value.chinese_visibility,
      image_visibility: value.image_visibility,
      updated_at: new Date(nowMs || Date.now()).toISOString(),
    };
    return delveta.storage.put(
      "settings",
      SETTING_ID,
      payload,
      row ? row.row_version : null
    );
  }

  return {
    SETTING_ID: SETTING_ID,
    MASK: MASK,
    DEFAULTS: DEFAULTS,
    normalize: normalize,
    maskSentence: maskSentence,
    splitMatches: splitMatches,
    load: load,
    save: save,
  };
});
