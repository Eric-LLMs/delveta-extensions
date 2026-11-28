/* Continuous word/example audio queue.
 *
 * One <audio> element is the only playback channel. A queue is a list of word records;
 * each word contributes two clips in order: word audio, then example audio. The queue
 * advances by word, never loops, and skips clips whose path is missing or whose load
 * fails. Every asynchronous continuation is guarded by a generation number so a stale
 * load/play callback cannot resume or advance a queue that the user has replaced.
 *
 * The module owns no vocabulary data and no signed URLs. The caller supplies:
 *   audio         an HTMLAudioElement
 *   media         an object with loadAudio(audio, path, force) and invalidate(path)
 *   resolvePath   function (word, "word" | "example") -> path | null
 *   onUpdate      function (snapshot) called whenever visible state changes
 *   onError       function (message) called for a playback failure
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.VocabAudioQueue = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var WORD = "word";
  var EXAMPLE = "example";

  function keyOf(word) {
    if (!word) return "";
    return String(word._key || word.word_id || word.word || "");
  }

  function signatureOf(words) {
    return (words || []).map(keyOf).join("\u0000");
  }

  function create(options) {
    var opts = options || {};
    var audio = opts.audio || null;
    var media = opts.media || null;
    var resolvePath = typeof opts.resolvePath === "function"
      ? opts.resolvePath
      : function () { return null; };
    var onUpdate = typeof opts.onUpdate === "function" ? opts.onUpdate : function () {};
    var onError = typeof opts.onError === "function" ? opts.onError : function () {};

    var queue = [];
    var index = 0;
    var type = WORD;
    var status = "idle"; // idle | loading | playing | paused | preview | stopped
    var generation = 0;
    var clip = null; // { path, type, index, generation }
    var previewing = false;
    var destroyed = false;
    var signature = "";
    var lastErrorAt = 0;

    function currentWord() {
      return queue[index] || null;
    }

    function pathFor(word, which) {
      if (!word) return null;
      try {
        return resolvePath(word, which) || null;
      } catch (err) {
        return null;
      }
    }

    function reportError(message) {
      var now = Date.now();
      if (now - lastErrorAt < 1200) return;
      lastErrorAt = now;
      try { onError(message); } catch (err) { /* UI callback must not break playback */ }
    }

    function snapshot() {
      var word = currentWord();
      var duration = 0;
      var currentTime = 0;
      if (audio) {
        if (Number.isFinite(audio.duration) && audio.duration > 0) duration = audio.duration;
        if (Number.isFinite(audio.currentTime) && audio.currentTime > 0) {
          currentTime = audio.currentTime;
        }
      }
      return {
        status: status,
        index: index,
        total: queue.length,
        word: word,
        type: type,
        position: queue.length ? (index + 1) + " / " + queue.length : "0 / 0",
        canPrev: index > 0,
        canNext: index < queue.length - 1,
        duration: duration,
        currentTime: currentTime,
        hasClip: Boolean(word && pathFor(word, type)),
        previewing: previewing,
        wordKey: keyOf(word),
      };
    }

    function emit() {
      if (destroyed) return;
      try { onUpdate(snapshot()); } catch (err) { /* UI callback must not break playback */ }
    }

    function resetAudio(position) {
      if (!audio) return;
      try { audio.pause(); } catch (err) { /* not loaded */ }
      try { audio.currentTime = position || 0; } catch (err) { /* metadata not ready */ }
    }

    function invalidate() {
      generation += 1;
      previewing = false;
      clip = null;
      status = "idle";
      resetAudio(0);
      return generation;
    }

    function setStatus(next) {
      status = next;
      emit();
    }

    function afterBlockedError(localGeneration) {
      if (localGeneration !== generation || destroyed) return;
      clip = null;
      status = "paused";
      emit();
    }

    async function loadAndPlay(path, localGeneration) {
      try {
        if (!media || typeof media.loadAudio !== "function") throw new Error("no media loader");
        await media.loadAudio(audio, path, false);
        if (localGeneration !== generation || destroyed) return "stale";
        await audio.play();
        if (localGeneration !== generation || destroyed) return "stale";
        status = "playing";
        emit();
        return "ok";
      } catch (err) {
        if (localGeneration !== generation || destroyed) return "stale";
        if (err && err.name === "NotAllowedError") {
          afterBlockedError(localGeneration);
          reportError("Playback needs a user gesture.");
          return "blocked";
        }
        // A stale signed URL is the usual failure. Re-sign once and retry.
        try {
          if (media && typeof media.invalidate === "function") media.invalidate(path);
          await media.loadAudio(audio, path, true);
          if (localGeneration !== generation || destroyed) return "stale";
          await audio.play();
          if (localGeneration !== generation || destroyed) return "stale";
          status = "playing";
          emit();
          return "ok";
        } catch (retryErr) {
          if (localGeneration !== generation || destroyed) return "stale";
          reportError(
            "Audio could not be played: " +
            (retryErr && retryErr.message ? retryErr.message : String(retryErr || err))
          );
          return "failed";
        }
      }
    }

    /**
     * Walk forward from (startIndex, startType), skipping missing or failed clips,
     * until one clip starts or the queue ends. This is a loop, not recursion, so a
     * book whose media is entirely absent cannot overflow the stack.
     */
    async function runFrom(startIndex, startType, localGeneration, isPreview) {
      index = Math.max(0, Math.min(startIndex, Math.max(0, queue.length - 1)));
      type = startType === EXAMPLE ? EXAMPLE : WORD;
      previewing = Boolean(isPreview);
      status = "loading";
      emit();

      while (queue.length && index < queue.length) {
        if (localGeneration !== generation || destroyed) return false;
        var word = queue[index];
        var path = pathFor(word, type);
        if (!path) {
          if (type === WORD) {
            type = EXAMPLE;
          } else {
            index += 1;
            type = WORD;
          }
          continue;
        }
        clip = { path: path, type: type, index: index, generation: localGeneration };
        var outcome = await loadAndPlay(path, localGeneration);
        if (outcome === "stale") return false;
        if (outcome === "blocked") return false;
        if (outcome === "ok") return true;
        clip = null;
        if (type === WORD) {
          type = EXAMPLE;
        } else {
          index += 1;
          type = WORD;
        }
        emit();
      }

      if (localGeneration !== generation || destroyed) return false;
      previewing = false;
      clip = null;
      type = WORD;
      index = Math.max(0, queue.length - 1);
      status = "stopped";
      emit();
      return false;
    }

    function stopPreview() {
      if (!previewing) return;
      invalidate();
      status = "stopped";
      type = WORD;
      emit();
    }

    function play() {
      if (!queue.length) return;
      if (previewing || status === "preview") {
        stopPreview();
      }
      var localGeneration = invalidate();
      runFrom(index, WORD, localGeneration, false);
    }

    function resume() {
      if (status === "paused" && clip && audio) {
        var localGeneration = ++generation;
        clip.generation = localGeneration;
        status = "loading";
        emit();
        audio.play().then(function () {
          if (localGeneration !== generation || destroyed) return;
          status = "playing";
          emit();
        }, function (err) {
          if (localGeneration !== generation || destroyed) return;
          if (err && err.name === "NotAllowedError") {
            status = "paused";
            reportError("Playback needs a user gesture.");
          } else {
            status = "stopped";
            clip = null;
          }
          emit();
        });
        return;
      }
      play();
    }

    function pause() {
      if (previewing || status === "preview") {
        stopPreview();
        return;
      }
      if (status !== "playing" && status !== "loading") return;
      generation += 1;
      if (audio) {
        try { audio.pause(); } catch (err) { /* not loaded */ }
      }
      status = "paused";
      emit();
    }

    function toggle() {
      if (previewing || status === "preview") {
        play();
        return;
      }
      if (status === "playing" || status === "loading") pause();
      else if (status === "paused") resume();
      else play();
    }

    function stop() {
      invalidate();
      type = WORD;
      status = "stopped";
      emit();
    }

    function next() {
      if (!queue.length) return;
      var wasPlaying = status === "playing" || status === "loading" || previewing;
      invalidate();
      if (index < queue.length - 1) index += 1;
      type = WORD;
      if (wasPlaying) {
        var localGeneration = generation;
        runFrom(index, WORD, localGeneration, false);
      } else {
        status = "stopped";
        emit();
      }
    }

    function previous() {
      if (!queue.length) return;
      var wasPlaying = status === "playing" || status === "loading" || previewing;
      invalidate();
      if (index > 0) index -= 1;
      type = WORD;
      if (wasPlaying) {
        var localGeneration = generation;
        runFrom(index, WORD, localGeneration, false);
      } else {
        status = "stopped";
        emit();
      }
    }

    function previewCurrentWord() {
      if (!queue.length) return;
      var word = currentWord();
      var path = pathFor(word, WORD);
      if (!path) {
        emit();
        return;
      }
      var localGeneration = invalidate();
      previewing = true;
      type = WORD;
      clip = { path: path, type: WORD, index: index, generation: localGeneration };
      status = "preview";
      emit();
      (async function () {
        try {
          if (!media || typeof media.loadAudio !== "function") throw new Error("no media loader");
          await media.loadAudio(audio, path, false);
          if (localGeneration !== generation || destroyed) return;
          await audio.play();
          if (localGeneration !== generation || destroyed) return;
          status = "preview";
          emit();
        } catch (err) {
          if (localGeneration !== generation || destroyed) return;
          if (!(err && err.name === "NotAllowedError")) {
            try {
              if (media && typeof media.invalidate === "function") media.invalidate(path);
              await media.loadAudio(audio, path, true);
              if (localGeneration !== generation || destroyed) return;
              await audio.play();
              if (localGeneration !== generation || destroyed) return;
              status = "preview";
              emit();
              return;
            } catch (retryErr) {
              if (localGeneration !== generation || destroyed) return;
              reportError(
                "Word audio could not be played: " +
                (retryErr && retryErr.message ? retryErr.message : String(retryErr || err))
              );
            }
          }
          previewing = false;
          clip = null;
          status = "stopped";
          emit();
        }
      })();
    }

    function setRate(rate) {
      if (!audio) return;
      var value = Number(rate);
      if (!Number.isFinite(value) || value <= 0) value = 1;
      // `load()` resets playbackRate to defaultPlaybackRate, so both carry the choice.
      audio.defaultPlaybackRate = value;
      audio.playbackRate = value;
    }

    function seek(seconds) {
      if (!audio) return;
      var value = Number(seconds);
      if (!Number.isFinite(value)) return;
      var limit = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : value;
      try { audio.currentTime = Math.max(0, Math.min(value, limit)); } catch (err) { /* metadata */ }
      emit();
    }

    function setWords(words, startKey, options) {
      if (destroyed) return;
      var opts2 = options || {};
      var next = Array.isArray(words) ? words.filter(Boolean) : [];
      var nextSignature = signatureOf(next);
      var nextIndex = 0;
      if (startKey) {
        for (var i = 0; i < next.length; i += 1) {
          if (keyOf(next[i]) === String(startKey)) { nextIndex = i; break; }
        }
      }

      if (nextSignature === signature && nextIndex === index) {
        emit();
        if (opts2.autoplay) play();
        else if (opts2.preview) previewCurrentWord();
        return;
      }

      invalidate();
      queue = next;
      index = nextIndex;
      type = WORD;
      status = queue.length ? "stopped" : "idle";
      signature = nextSignature;
      emit();
      if (opts2.autoplay) play();
      else if (opts2.preview) previewCurrentWord();
    }

    function clear() {
      invalidate();
      queue = [];
      index = 0;
      type = WORD;
      signature = "";
      status = "idle";
      emit();
    }

    function handleEnded() {
      if (destroyed) return;
      if (!clip || clip.generation !== generation) return;
      if (previewing) {
        previewing = false;
        clip = null;
        type = WORD;
        status = "stopped";
        resetAudio(0);
        emit();
        return;
      }
      if (status !== "playing" && status !== "loading") return;
      var nextIndex = type === WORD ? index : index + 1;
      var nextType = type === WORD ? EXAMPLE : WORD;
      if (nextIndex >= queue.length) {
        clip = null;
        type = WORD;
        index = Math.max(0, queue.length - 1);
        status = "stopped";
        resetAudio(0);
        emit();
        return;
      }
      var localGeneration = ++generation;
      runFrom(nextIndex, nextType, localGeneration, false);
    }

    function handleTimeUpdate() {
      if (status === "playing" || status === "paused" || status === "preview") emit();
    }

    function handleLoadedMetadata() {
      emit();
    }

    function destroy() {
      if (destroyed) return;
      stop();
      destroyed = true;
      queue = [];
      if (audio) {
        audio.removeEventListener("ended", handleEnded);
        audio.removeEventListener("timeupdate", handleTimeUpdate);
        audio.removeEventListener("loadedmetadata", handleLoadedMetadata);
      }
    }

    if (audio) {
      audio.addEventListener("ended", handleEnded);
      audio.addEventListener("timeupdate", handleTimeUpdate);
      audio.addEventListener("loadedmetadata", handleLoadedMetadata);
    }

    return {
      setWords: setWords,
      play: play,
      pause: pause,
      resume: resume,
      toggle: toggle,
      next: next,
      previous: previous,
      stop: stop,
      clear: clear,
      seek: seek,
      setRate: setRate,
      previewCurrentWord: previewCurrentWord,
      snapshot: snapshot,
      destroy: destroy,
    };
  }

  return { create: create };
});
