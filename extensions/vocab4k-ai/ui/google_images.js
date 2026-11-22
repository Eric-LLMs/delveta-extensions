/* Open a Google Images search for one word in the OS browser.
 *
 * The extension frame has no network access. The `external_links` permission grants
 * only a popup that the Electron main process intercepts and hands to the OS browser;
 * it does not add fetch/WebSocket reachability. `window.open(..., "noopener")` returns
 * null even on success, so focus is the only signal available for the copy fallback.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.VocabGoogleImages = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var BASE = "https://www.google.com/search?tbm=isch&q=";
  var FALLBACK_DELAY_MS = 1200;

  function url(word) {
    var value = word && typeof word === "object" ? word.word : word;
    return BASE + encodeURIComponent(String(value == null ? "" : value).trim());
  }

  function open(word, options) {
    var opts = options || {};
    var target = url(word);
    var opened = null;
    try {
      opened = window.open(target, "_blank", "noopener");
    } catch (err) {
      opened = null;
    }
    if (typeof opts.notify === "function") {
      opts.notify("Opening Google Images in your browser…");
    }
    // With noopener the return value is null by specification. If the OS browser took
    // focus, the click worked; if this window still has focus, copy the link instead.
    setTimeout(function () {
      if (opened) return;
      if (typeof document !== "undefined" && !document.hasFocus()) return;
      var fallback = "If Google Images did not open, copy this link: " + target;
      if (typeof opts.copyText !== "function") {
        if (typeof opts.notify === "function") opts.notify(fallback);
        return;
      }
      opts.copyText(target, function (ok) {
        if (typeof opts.notify === "function") {
          opts.notify(ok ? "Google Images link copied as a fallback." : fallback);
        }
      });
    }, FALLBACK_DELAY_MS);
  }

  return { url: url, open: open };
});
