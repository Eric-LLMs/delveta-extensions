/* Local course folders.
 *
 * A folder the user picks is owned by the host, not by this page: the host stores the
 * grant, confines reads to it, and hands back an opaque grant id plus relative files.
 * Nothing here sees an absolute path, and no course data is uploaded — the word
 * database, images and audio stay on this computer while favourites and progress
 * keep using the normal account storage.
 *
 * A local pack uses the same layout the converter writes into a Book Data Pack:
 *
 *   <folder>/datapack.json          dataset_id, title, data_file, media_root
 *   <folder>/data/words.json        the dataset the app mounts
 *   <folder>/media/<unit>/...       images and audio referenced by each word
 *
 * `<folder>` may itself be a pack root, or a directory that contains pack directories
 * (for example an extracted course tree). Discovery is bounded so a folder holding tens
 * of thousands of media files is never walked file by file.
 */
(function (root, factory) {
  var api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.VocabLocalData = api;
})(typeof window !== "undefined" ? window : globalThis, function (root) {
  "use strict";

  var GRANT_KEY = "vocab4k:localdata:grant";
  var MAX_DEPTH = 3;
  var MAX_DIRS = 120;
  var SKIP_DIRS = new Set([
    "media", "data", "ui", "packs", "node_modules", "images", "audio",
    "__macosx", "system volume information", "$recycle.bin",
  ]);

  function LocalDataError(code, message) {
    this.name = "LocalDataError";
    this.code = code;
    this.message = message;
    if (Error.captureStackTrace) Error.captureStackTrace(this, LocalDataError);
  }
  LocalDataError.prototype = Object.create(Error.prototype);
  LocalDataError.prototype.constructor = LocalDataError;

  function api() {
    return root.delveta && root.delveta.localData ? root.delveta.localData : null;
  }

  function supported() {
    return Boolean(api());
  }

  function savedGrantId() {
    try {
      return root.localStorage.getItem(GRANT_KEY) || "";
    } catch (err) {
      return "";
    }
  }

  function rememberGrant(grantId) {
    try {
      if (grantId) root.localStorage.setItem(GRANT_KEY, String(grantId));
      else root.localStorage.removeItem(GRANT_KEY);
    } catch (err) { /* private mode: the grant still works for this session */ }
  }

  function join(relative, name) {
    return relative ? relative + "/" + name : name;
  }

  function safeRelative(value, label) {
    var text = String(value == null ? "" : value).replace(/\\/g, "/").replace(/^\/+/, "");
    var parts = text.split("/").filter(function (part) { return part && part !== "."; });
    if (parts.indexOf("..") >= 0) {
      throw new LocalDataError("INVALID_PACK", label + " leaves the chosen folder");
    }
    return parts.join("/");
  }

  async function grants() {
    if (!api()) return [];
    var list = await api().list();
    return Array.isArray(list) ? list : [];
  }

  async function chooseFolder() {
    if (!api()) throw new LocalDataError("UNSUPPORTED", "this host cannot read local folders");
    var grant = await api().pickDirectory();
    if (!grant || !grant.grant_id) return null;
    rememberGrant(grant.grant_id);
    return grant;
  }

  async function forget(grantId) {
    if (!api() || !grantId) return [];
    var result = await api().revoke(grantId);
    if (savedGrantId() === grantId) rememberGrant("");
    return (result && result.grants) || [];
  }

  function readDatapack(grantId, packRel) {
    var href = api().url(grantId, join(packRel, "datapack.json"));
    return fetch(href, { credentials: "omit" }).then(function (response) {
      if (!response.ok) {
        throw new LocalDataError("PACK_UNREADABLE", "datapack.json could not be read");
      }
      return response.json();
    });
  }

  function describeDatapack(grantId, packRel, raw) {
    if (!raw || typeof raw !== "object" || typeof raw.dataset_id !== "string" || !raw.dataset_id) {
      throw new LocalDataError("INVALID_PACK", "datapack.json has no dataset_id");
    }
    var dataFile = safeRelative(raw.data_file || "data/words.json", "data_file");
    if (!dataFile) {
      throw new LocalDataError("INVALID_PACK", "datapack.json has no data_file");
    }
    return {
      rel: packRel,
      dataset_id: raw.dataset_id,
      title: typeof raw.title === "string" && raw.title ? raw.title : raw.dataset_id,
      version: raw.version || "unknown",
      record_count: Number(raw.record_count) || 0,
      data_file: dataFile,
      media_root: safeRelative(raw.media_root || "media", "media_root"),
    };
  }

  /** Packs under one granted folder, found without walking every media file. */
  async function discover(grantId) {
    if (!api() || !grantId) return [];
    var queue = [{ rel: "", depth: 0 }];
    var visited = 0;
    var packs = [];
    var seen = new Set();
    while (queue.length && visited < MAX_DIRS) {
      var current = queue.shift();
      visited += 1;
      var entries;
      try {
        entries = await api().files(grantId, current.rel);
      } catch (err) {
        if (!current.rel) throw err;
        continue; // one unreadable subdirectory must not hide the rest of the course
      }
      if (!Array.isArray(entries)) continue;
      var names = new Set(entries.map(function (entry) { return entry.name; }));
      if (names.has("datapack.json")) {
        try {
          var raw = await readDatapack(grantId, current.rel);
          var pack = describeDatapack(grantId, current.rel, raw);
          if (!seen.has(pack.rel)) {
            seen.add(pack.rel);
            packs.push(pack);
          }
        } catch (err) {
          if (!current.rel) throw err;
        }
        continue; // a pack root is a leaf: its media/ and data/ are not searched
      }
      if (current.depth >= MAX_DEPTH) continue;
      entries.forEach(function (entry) {
        if (entry.type !== "dir") return;
        var name = String(entry.name || "");
        if (!name || name.charAt(0) === ".") return;
        if (SKIP_DIRS.has(name.toLowerCase())) return;
        queue.push({ rel: join(current.rel, name), depth: current.depth + 1 });
      });
    }
    return packs;
  }

  function mediaBase(grantId, packRel) {
    var base = api().url(grantId, packRel);
    return base.charAt(base.length - 1) === "/" ? base : base + "/";
  }

  async function loadDataset(grantId, pack) {
    if (!api() || !grantId) throw new LocalDataError("NO_GRANT", "no local folder is selected");
    var href = api().url(grantId, join(pack.rel, pack.data_file));
    var response = await fetch(href, { credentials: "omit" });
    if (!response.ok) {
      throw new LocalDataError("DATASET_UNREADABLE", "the word database could not be read (HTTP " + response.status + ")");
    }
    var dataset = await response.json();
    if (!dataset || !Array.isArray(dataset.items)) {
      throw new LocalDataError("INVALID_PACK", "the word database has no items");
    }
    return {
      dataset: dataset,
      meta: {
        dataset_id: pack.dataset_id,
        title: pack.title,
        pack_id: null,
        imported_at: null,
        isDemo: false,
        media_base: mediaBase(grantId, pack.rel),
        record_count: pack.record_count || dataset.items.length,
        // Saved images are written back into this pack, so every card carries the
        // grant and the pack's path relative to the granted folder.
        grant_id: grantId,
        pack_rel: pack.rel,
      },
    };
  }

  return {
    LocalDataError: LocalDataError,
    supported: supported,
    savedGrantId: savedGrantId,
    rememberGrant: rememberGrant,
    grants: grants,
    chooseFolder: chooseFolder,
    forget: forget,
    discover: discover,
    loadDataset: loadDataset,
    mediaBase: mediaBase,
  };
});
