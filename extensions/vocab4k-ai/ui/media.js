/* Signed asset URLs for course media.
 *
 * Every file under ui/media is served from the extension origin and needs a token.
 * Tokens are short-lived, so this module caches a URL only until just before the
 * token expires, then re-signs. A failed load (expired token while the card sat on
 * screen) triggers one re-sign and one retry before surfacing the error.
 */
(function (root) {
  "use strict";

  var TTL_MS = 9 * 60 * 1000; // host tokens live 600 s; stay under it
  var cache = new Map();

  function tokenFor(path, signed) {
    if (signed && signed.tokens && signed.tokens[path]) return signed.tokens[path];
    if (signed && signed.token) return signed.token;
    return null;
  }

  // Local folders are addressed by an absolute ext:// URL the host already guards;
  // signing does not apply to them (there is no server-side package to sign).
  function isAbsolute(path) {
    return /^[a-z][a-z0-9+.-]*:/i.test(String(path || ""));
  }

  async function url(path) {
    if (isAbsolute(path)) return path;
    var hit = cache.get(path);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.url;
    var signed = await delveta.assets.sign([path]);
    var token = tokenFor(path, signed);
    if (!token) throw new Error("no asset token for " + path);
    var href = delveta.assets.url(path, token);
    cache.set(path, { url: href, at: Date.now() });
    return href;
  }

  function invalidate(path) {
    cache.delete(path);
  }

  /** Point an <img> at a signed URL; returns the URL it used. */
  async function setImage(img, path) {
    var href = await url(path);
    img.src = href;
    img.dataset.assetPath = path;
    return href;
  }

  async function loadAudio(audio, path, force) {
    if (!force && audio.dataset.assetPath === path && audio.getAttribute("src")) return audio.src;
    var href = await url(path);
    audio.dataset.assetPath = path;
    audio.src = href;
    audio.load();
    return href;
  }

  async function playAudio(audio, path) {
    try {
      await loadAudio(audio, path);
      await audio.play();
      return true;
    } catch (err) {
      if (err && err.name === "NotAllowedError") return false;
      // One retry with a fresh token; a stale document token is the usual cause.
      // `force` is required: the element still holds the failed src and assetPath.
      try {
        invalidate(path);
        await loadAudio(audio, path, true);
        await audio.play();
        return true;
      } catch (retryErr) {
        return false;
      }
    }
  }

  async function loadDataset(path) {
    var href = await url(path); // absolute local URLs are returned unchanged
    var response = await fetch(href, { credentials: "omit" });
    if (!response.ok) throw new Error("dataset fetch failed: HTTP " + response.status);
    return response.json();
  }

  root.VocabMedia = {
    url: url,
    invalidate: invalidate,
    setImage: setImage,
    loadAudio: loadAudio,
    playAudio: playAudio,
    loadDataset: loadDataset,
  };
})(window);
