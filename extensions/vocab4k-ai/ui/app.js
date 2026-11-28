/* Vocabulary 4K — view layer.
 *
 * Responsibilities:
 *   - mount the packaged demo dataset and every imported Book Data Pack
 *   - browse sources/units, show the audio-first card, flip it, grade a word
 *   - run a review pass across every mounted source (scheduler.js + session.js + store.js)
 *   - import, list and delete Data Packs, with upload progress
 *   - show per-Book and overall progress from persisted summaries
 *   - hand a word's context to the host Agent (the extension never calls a model)
 *
 * There is no vocabulary data or review state in this file: words come from the demo
 * asset plus pack assets, progress comes from delveta.storage, and scheduling comes
 * from scheduler.js. A word's stable identity is "<dataset_id>::<word_id>"; the
 * host-generated pack id is only a storage location, never part of progress identity.
 */
(function () {
  "use strict";

  var DEMO_ID = "package:default";
  var SEARCH_LIMIT = 60;
  var WHOLE_BOOK_ID = "__whole_book__";
  // The speed control steps by 0.2×; keep this list in step with the options in index.html.
  var PLAYBACK_SPEEDS = [0.6, 0.8, 1, 1.2, 1.4, 1.6, 1.8, 2];

  var state = {
    sources: [],
    bySource: new Map(),
    unitsById: new Map(),
    byKey: new Map(),
    sourceId: null,
    unitId: null,
    view: "learn",
    selectedWord: null,
    ready: false,
    unitProgress: new Map(),
    search: "",
    dueCount: 0,
    dueByKey: new Map(),
    session: null,
    sessionTotal: 0,
    practiceMode: "compare",
    lang: "both",
    playbackRate: 1,
    autoAudio: true,
    audioUnlocked: false,
    lastAutoKey: null,
    activeCard: null,
    cardSettings: {
      word_visibility: "show",
      example_visibility: "show",
      chinese_visibility: "show",
      image_visibility: "hide",
    },
    revealWord: false,
    revealExample: false,
    summaries: new Map(),
    packErrors: new Map(),
    packList: [],
    localPacks: [],
    localErrors: new Map(),
    importBefore: null,
    marksLoaded: false,
    favoritesGroup: "stars",
    favoritesSort: "stars_desc",
    favoritesStar: 0,
    favoritesTag: "",
    favoritesKey: null,
    // The list on screen owns the player. An explicit selection bumps `selectionEpoch`;
    // player ticks are ignored until the newly drawn list seats the queue and copies the
    // epoch into `playerEpoch`, so a tick from the previous list cannot drag the card back.
    selectionEpoch: 0,
    playerEpoch: 0,
    queueKeys: new Set(),
  };

  var player = null;

  // ── tiny DOM helpers ──────────────────────────────────────────────────────

  function $(id) {
    return document.getElementById(id);
  }

  function h(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (name) {
        var value = attrs[name];
        if (value === null || value === undefined || value === false) return;
        if (name === "class") node.className = value;
        else if (name === "text") node.textContent = value;
        else if (name.indexOf("on") === 0) node.addEventListener(name.slice(2), value);
        else if (name === "dataset") {
          Object.keys(value).forEach(function (key) { node.dataset[key] = value[key]; });
        } else node.setAttribute(name, value === true ? "" : value);
      });
    }
    (children || []).forEach(function (child) {
      if (child === null || child === undefined || child === false) return;
      node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    });
    return node;
  }

  function copyIcon() {
    var ns = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    var back = document.createElementNS(ns, "path");
    back.setAttribute("d", "M5 15V5a2 2 0 0 1 2-2h10");
    back.setAttribute("fill", "none");
    back.setAttribute("stroke", "currentColor");
    back.setAttribute("stroke-width", "1.8");
    back.setAttribute("stroke-linecap", "round");
    var front = document.createElementNS(ns, "rect");
    front.setAttribute("x", "9");
    front.setAttribute("y", "9");
    front.setAttribute("width", "11");
    front.setAttribute("height", "11");
    front.setAttribute("rx", "2");
    front.setAttribute("fill", "none");
    front.setAttribute("stroke", "currentColor");
    front.setAttribute("stroke-width", "1.8");
    svg.appendChild(back);
    svg.appendChild(front);
    return svg;
  }

  function makeCopyButton(label, successMessage, getText) {
    var button = h("button", {
      type: "button",
      class: "copy-btn",
      title: label,
      "aria-label": label,
      onclick: function (event) {
        event.stopPropagation();
        copyText(getText(), function (ok) {
          toast(ok ? successMessage : "Copy was blocked; select the text instead.");
        });
      },
    });
    button.appendChild(copyIcon());
    return button;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  // Dictionaries delimit a phonemic transcription with slashes. Pack data carries the
  // bare transcription, and some older packs include their own delimiters.
  function formatIpa(value) {
    var text = String(value || "").trim();
    if (!text) return "";
    text = text.replace(/^[/\[]/, "").replace(/[/\]]$/, "").trim();
    return text ? "/" + text + "/" : "";
  }

  function setText(node, value) {
    if (node) node.textContent = value;
  }

  function toast(message) {
    var node = $("toast");
    node.textContent = message;
    node.classList.add("show");
    clearTimeout(toast._timer);
    toast._timer = setTimeout(function () { node.classList.remove("show"); }, 2800);
  }

  function copyText(text, done) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, function () { fallbackCopy(text, done); });
    } else {
      fallbackCopy(text, done);
    }
  }

  function readPref(key, fallback) {
    try {
      var raw = window.localStorage.getItem(key);
      return raw === null ? fallback : raw;
    } catch (err) {
      return fallback;
    }
  }

  function writePref(key, value) {
    try { window.localStorage.setItem(key, String(value)); } catch (err) { /* private mode */ }
  }

  function setStorageState(text, kind) {
    var pill = $("storage-state");
    pill.textContent = text;
    pill.className = "pill" + (kind ? " " + kind : "");
  }

  function formatBytes(value) {
    var bytes = Number(value) || 0;
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  }

  // ── time formatting ───────────────────────────────────────────────────────

  function relativeDue(value, nowMs) {
    var due = Date.parse(value);
    if (!Number.isFinite(due)) return "not scheduled";
    var delta = due - nowMs;
    if (delta <= 0) return "due now";
    var minutes = Math.round(delta / 60000);
    if (minutes < 60) return "in " + minutes + " min";
    var hours = Math.round(minutes / 60);
    if (hours < 36) return "in " + hours + " h";
    return "in " + VocabScheduler.describeInterval(delta / 86400000);
  }

  function localTime(value) {
    var parsed = Date.parse(value);
    if (!Number.isFinite(parsed)) return "never";
    try {
      return new Date(parsed).toLocaleString();
    } catch (err) {
      return new Date(parsed).toISOString();
    }
  }

  // ── mounted sources ───────────────────────────────────────────────────────

  function sourceOf(word) {
    return word ? state.bySource.get(word._dataset_id) : null;
  }

  function wholeBookUnit(source) {
    return {
      id: WHOLE_BOOK_ID,
      _id: source.dataset_id + "::" + WHOLE_BOOK_ID,
      dataset_id: source.dataset_id,
      book: null,
      unit: null,
      label: "Whole Book",
      word_count: source.items.length,
      whole_book: true,
    };
  }

  function wordsForUnit(source, unit) {
    if (!source || !unit) return [];
    if (unit.whole_book) {
      return source.items.slice().sort(function (a, b) {
        var left = Number(a.index_global);
        var right = Number(b.index_global);
        if (Number.isFinite(left) && Number.isFinite(right) && left !== right) {
          return left - right;
        }
        return String(a._key).localeCompare(String(b._key));
      });
    }
    return (source.wordsByUnit.get(unit.id) || []).slice();
  }

  function searchMatches() {
    var query = state.search.toLowerCase();
    if (!query) return [];
    var matches = [];
    state.sources.forEach(function (source) {
      source.items.forEach(function (word) {
        if (
          word.word.toLowerCase().indexOf(query) >= 0 ||
          (word.meaning || "").toLowerCase().indexOf(query) >= 0 ||
          (word.meaning_zh || "").indexOf(query) >= 0 ||
          (word.example || "").toLowerCase().indexOf(query) >= 0 ||
          (word.example_zh || "").indexOf(query) >= 0
        ) {
          matches.push(word);
        }
      });
    });
    return matches;
  }

  function deriveUnits(items, datasetId) {
    var groups = new Map();
    items.forEach(function (item) {
      var key = item.unit_key || "unknown";
      var list = groups.get(key);
      if (!list) { list = []; groups.set(key, list); }
      list.push(item);
    });
    var units = [];
    groups.forEach(function (rows, key) {
      rows.sort(function (a, b) {
        return Number(a.index_in_unit || 0) - Number(b.index_in_unit || 0);
      });
      var head = rows[0];
      units.push({
        id: key,
        book: head.book,
        unit: head.unit,
        label: head.unit_label || key,
        word_count: rows.length,
        first_index: head.index_global,
        last_index: rows[rows.length - 1].index_global,
      });
    });
    units.sort(function (a, b) {
      return (Number(a.book || 0) - Number(b.book || 0)) ||
        (Number(a.unit || 0) - Number(b.unit || 0)) ||
        String(a.id).localeCompare(String(b.id));
    });
    return units;
  }

  function addSource(raw, meta) {
    var datasetId = meta.dataset_id;
    if (state.bySource.has(datasetId)) return null;
    var source = {
      dataset_id: datasetId,
      title: meta.title,
      pack_id: meta.pack_id || null,
      imported_at: meta.imported_at || null,
      isDemo: Boolean(meta.isDemo),
      media_base: meta.media_base || "",
      grant_id: meta.grant_id || "",
      pack_rel: meta.pack_rel || "",
      dataset_version: raw.dataset_version || "unknown",
      record_count: Number(meta.record_count) || (raw.items || []).length,
      items: [],
      wordsByUnit: new Map(),
      units: [],
      keys: new Set(),
    };
    (raw.items || []).forEach(function (item) {
      var word = Object.assign({}, item, {
        _dataset_id: datasetId,
        _dataset_title: source.title,
        _media_base: source.media_base,
        _grant_id: source.grant_id,
        _pack_rel: source.pack_rel,
        _key: VocabStore.keyFor(datasetId, item.word_id),
        _unit_id: datasetId + "::" + item.unit_key,
      });
      source.items.push(word);
      source.keys.add(item.word_id);
      var list = source.wordsByUnit.get(item.unit_key);
      if (!list) { list = []; source.wordsByUnit.set(item.unit_key, list); }
      list.push(word);
      state.byKey.set(word._key, word);
    });

    var units = (raw.units && raw.units.length ? raw.units : deriveUnits(raw.items || []));
    units.forEach(function (unit) {
      var copy = Object.assign({}, unit, {
        _id: datasetId + "::" + unit.id,
        dataset_id: datasetId,
      });
      source.units.push(copy);
      state.unitsById.set(copy._id, copy);
    });
    var whole = wholeBookUnit(source);
    source.units.push(whole);
    state.unitsById.set(whole._id, whole);
    source.word_count = source.items.length;
    state.sources.push(source);
    state.bySource.set(datasetId, source);
    return source;
  }

  async function loadDemo() {
    var dataset;
    try {
      dataset = await VocabMedia.loadDataset("data/words.json");
    } catch (err) {
      setMeta("Could not load the demo data.");
      renderFatal("The packaged demo dataset could not be read.", err);
      throw err;
    }
    return addSource(dataset, {
      dataset_id: DEMO_ID,
      title: "Demo",
      isDemo: true,
      media_base: "",
      record_count: (dataset.items || []).length,
    });
  }

  // ── local course folders ──────────────────────────────────────────────────

  function localErrorText(err) {
    if (!err) return "unknown error";
    if (err.code === "PERMISSION_DENIED") {
      return "the Local data permission is not granted for this extension";
    }
    if (err.code === "UNSUPPORTED") return "this app version cannot read local folders";
    return err.message || String(err);
  }

  function setLocalStatus(text, kind) {
    var node = $("local-data-status");
    if (!node) return;
    node.className = "status" + (kind ? " " + kind : "");
    setText(node, text || "");
  }

  function renderLocalFolder(grant, missing) {
    var node = $("local-data-folder");
    var forget = $("local-data-forget");
    if (!node) return;
    node.classList.toggle("is-missing", Boolean(missing));
    if (grant) {
      setText(node, "Folder: " + grant.label);
      if (forget) forget.hidden = false;
    } else if (missing) {
      setText(node, "Folder unavailable on this computer");
      if (forget) forget.hidden = false;
    } else {
      setText(node, "No folder selected");
      if (forget) forget.hidden = true;
    }
  }

  // Local packs load before imported server packs: a local folder is the user's own
  // copy, and addSource() keeps the first source for a dataset id. Progress keys off
  // dataset_id, so the same folder on another computer reconnects to the same history.
  async function loadLocalData() {
    state.localPacks = [];
    state.localErrors = new Map();
    var choose = $("local-data-choose");
    renderLocalFolder(null, false);
    if (!window.VocabLocalData || !VocabLocalData.supported()) {
      if (choose) choose.disabled = true;
      setLocalStatus("This app version cannot read folders on this computer.", "err");
      return;
    }
    var grantId = VocabLocalData.savedGrantId();
    var list = [];
    try {
      list = await VocabLocalData.grants();
    } catch (err) {
      setLocalStatus("Local folders are unavailable: " + localErrorText(err), "err");
      return;
    }
    if (!grantId) {
      setLocalStatus("No local folder selected. The demo and imported books still work.", "");
      return;
    }
    var grant = list.filter(function (row) { return row.grant_id === grantId; })[0] || null;
    if (!grant) {
      renderLocalFolder(null, true);
      setLocalStatus("Choose your data folder again on this computer.", "err");
      return;
    }
    renderLocalFolder(grant, false);
    if (!grant.available) {
      setLocalStatus("The folder cannot be read right now. Reconnect it and try again.", "err");
      return;
    }
    try {
      var packs = await VocabLocalData.discover(grantId);
      state.localPacks = packs;
      if (!packs.length) {
        setLocalStatus("No data pack (datapack.json) was found in this folder.", "err");
        return;
      }
      for (var index = 0; index < packs.length; index += 1) {
        var pack = packs[index];
        try {
          var loaded = await VocabLocalData.loadDataset(grantId, pack);
          if (!addSource(loaded.dataset, loaded.meta)) {
            state.localErrors.set(pack.dataset_id, "another mounted folder already provides this dataset");
          }
        } catch (err) {
          state.localErrors.set(pack.dataset_id, localErrorText(err));
        }
      }
      var failed = state.localErrors.size;
      setLocalStatus(
        packs.length + " local pack" + (packs.length === 1 ? "" : "s") +
          (failed ? " · " + failed + " could not be read" : " · read from this computer"),
        failed ? "err" : "ok"
      );
    } catch (err) {
      setLocalStatus("Could not read the folder: " + localErrorText(err), "err");
    }
  }

  async function chooseLocalFolder() {
    if (!window.VocabLocalData || !VocabLocalData.supported()) return;
    var button = $("local-data-choose");
    if (button) button.disabled = true;
    setLocalStatus("Choose the folder that holds your vocabulary data…", "");
    try {
      var grant = await VocabLocalData.chooseFolder();
      if (!grant) {
        setLocalStatus("No folder was selected.", "");
        return;
      }
      await reloadMountedData();
      toast("Local folder connected.");
    } catch (err) {
      setLocalStatus("Could not use that folder: " + localErrorText(err), "err");
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function forgetLocalFolder() {
    if (!window.VocabLocalData || !VocabLocalData.supported()) return;
    var grantId = VocabLocalData.savedGrantId();
    var ok = window.confirm(
      "Forget this local data folder?\n\nThe files stay on this computer; the extension " +
      "stops reading them. Your favourites and progress are kept."
    );
    if (!ok) return;
    try {
      await VocabLocalData.forget(grantId);
      await reloadMountedData();
      toast("Local folder forgotten.");
    } catch (err) {
      setLocalStatus("Could not forget the folder: " + localErrorText(err), "err");
    }
  }

  async function loadPacks() {
    state.packErrors = new Map();
    if (!window.delveta || !delveta.datapacks) {
      state.packErrors.set("api", "This host does not expose the Data Pack API.");
      return [];
    }
    var packs;
    try {
      var listed = await delveta.datapacks.list();
      packs = (listed && listed.datapacks) || [];
    } catch (err) {
      state.packErrors.set("api", err && err.message ? err.message : String(err));
      return [];
    }
    state.packList = packs;
    // Each pack is an independent file: read them together, then mount them in list
    // order so the selector order does not depend on which read finished first.
    var loaded = await Promise.all(packs.map(async function (pack) {
      var base = "packs/" + pack.pack_id + "/";
      var dataFile = pack.data_file || "data/words.json";
      try {
        return { pack: pack, base: base, dataset: await VocabMedia.loadDataset(base + dataFile) };
      } catch (err) {
        return { pack: pack, error: err };
      }
    }));
    loaded.forEach(function (item) {
      if (item.error) {
        state.packErrors.set(
          item.pack.dataset_id,
          item.error && item.error.message ? item.error.message : String(item.error)
        );
        return;
      }
      addSource(item.dataset, {
        dataset_id: item.pack.dataset_id,
        title: item.pack.title || item.pack.dataset_id,
        pack_id: item.pack.pack_id,
        imported_at: item.pack.imported_at,
        media_base: item.base,
        record_count: item.pack.record_count,
      });
    });
    return packs;
  }

  async function resetSources() {
    if (player) player.clear();
    state.sources = [];
    state.bySource = new Map();
    state.unitsById = new Map();
    state.byKey = new Map();
    state.unitProgress = new Map();
    state.summaries = new Map();
    state.selectedWord = null;
    state.session = null;
    state.activeCard = null;
    state.dueByKey = new Map();
    state.dueCount = 0;
    updateDueBadge();
  }

  async function reloadMountedData() {
    var keepUnit = state.unitId;
    var keepSource = state.sourceId;
    await resetSources();
    await loadDemo();
    await loadLocalData();
    await loadPacks();
    buildSelectors();
    var unit = keepUnit ? state.unitsById.get(keepUnit) : null;
    if (unit) selectUnit(keepUnit, { silent: true });
    else {
      var source = state.bySource.get(keepSource) || state.sources[0];
      var first = source && source.units[0];
      if (first) selectUnit(first._id, { silent: true });
    }
    await loadSummary();
    updateFavoriteBadge();
    refreshPacksView({ skipList: true });
    updateMeta();
  }

  function updateMeta() {
    var total = state.sources.reduce(function (sum, source) {
      return sum + source.word_count;
    }, 0);
    var packCount = state.sources.filter(function (source) { return !source.isDemo; }).length;
    setMeta(
      total + " words · " + (packCount ? packCount + " imported book" + (packCount === 1 ? "" : "s") : "demo only")
    );
  }

  function setMeta(text) {
    setText($("meta"), text);
  }

  // ── selectors ─────────────────────────────────────────────────────────────

  function buildSelectors() {
    var bookSelect = $("book-select");
    clear(bookSelect);
    state.sources.forEach(function (source) {
      var suffix = source.isDemo ? " · built in" : " · " + source.word_count + " words";
      bookSelect.appendChild(h("option", {
        value: source.dataset_id,
        text: source.title + suffix,
      }));
    });
    if (state.sourceId) bookSelect.value = state.sourceId;
    var source = state.bySource.get(state.sourceId);
    populateUnits(source, state.unitId);
  }

  function populateUnits(source, currentUnitId) {
    var unitSelect = $("unit-select");
    clear(unitSelect);
    if (!source) return;
    source.units.forEach(function (unit) {
      unitSelect.appendChild(h("option", {
        value: unit._id,
        text: unit.whole_book
          ? "Whole Book (" + unit.word_count + ")"
          : "Unit " + unit.unit + " (" + unit.word_count + ")",
      }));
    });
    if (currentUnitId) unitSelect.value = currentUnitId;
  }

  function selectSource(datasetId) {
    var source = state.bySource.get(datasetId);
    if (!source) return;
    var first = source.units[0];
    if (first) selectUnit(first._id);
  }

  function selectUnit(unitId, options) {
    var unit = state.unitsById.get(unitId);
    if (!unit) {
      var source = state.sources[0];
      var fallback = source && source.units[0];
      if (!fallback) return;
      unit = fallback;
      unitId = unit._id;
    }
    var source = state.bySource.get(unit.dataset_id);
    state.sourceId = unit.dataset_id;
    state.unitId = unitId;
    state.search = "";
    $("search-input").value = "";
    $("search-clear").hidden = true;
    $("book-select").value = unit.dataset_id;
    populateUnits(source, unitId);
    if (!options || !options.silent) {
      writePref("vocab4k:unit", unitId);
      writePref("vocab4k:source", unit.dataset_id);
    }
    var words = wordsForUnit(source, unit);
    var keep = state.selectedWord && words.some(function (word) {
      return word._key === state.selectedWord._key;
    });
    if (!keep) state.selectedWord = words[0] || null;
    // The drawn list is the queue. Seat it before the async render so audio from the
    // previous book/unit cannot keep ticking behind the new list.
    bumpSelection();
    syncPlayerForCard(state.selectedWord);
    renderUnit();
  }

  // ── progress helpers ──────────────────────────────────────────────────────

  async function loadSummary() {
    await loadProgress(false);
  }

  async function refreshDue() {
    var now = Date.now();
    var total = 0;
    for (var index = 0; index < state.sources.length; index += 1) {
      var source = state.sources[index];
      try {
        var row = await VocabStore.refreshDueCount(source, now);
        var value = (row && row.value) || {};
        state.summaries.set(source.dataset_id, value);
        total += Number(value.due_count) || 0;
      } catch (err) {
        setStorageState("storage error", "err");
      }
    }
    state.dueCount = total;
    updateDueBadge();
    return total;
  }

  async function loadProgress(force) {
    var now = Date.now();
    setText($("progress-note"), "Reading storage…");
    // Each mounted source has its own summary row; the chains are independent.
    var results = await Promise.all(state.sources.map(async function (source) {
      try {
        var row = force
          ? await VocabStore.rebuildSummary(source, now)
          : await VocabStore.ensureSummary(source, now);
        row = await VocabStore.refreshDueCount(source, now);
        return { source: source, value: (row && row.value) || {} };
      } catch (err) {
        return { source: source, error: err };
      }
    }));
    var totalDue = 0;
    var latest = null;
    var failure = null;
    results.forEach(function (result) {
      if (result.error) {
        failure = failure || result.error;
        return;
      }
      var value = result.value;
      state.summaries.set(result.source.dataset_id, value);
      totalDue += Number(value.due_count) || 0;
      if (!latest || String(value.last_updated || "") > latest) {
        latest = String(value.last_updated || "");
      }
    });
    state.dueCount = totalDue;
    updateDueBadge();
    if (failure) {
      setStorageState("storage error", "err");
      setText($("progress-note"), "Could not read progress: " + (failure.message || failure));
      return;
    }
    setStorageState("storage ready", "ok");
    renderStats(latest);
    setText($("progress-note"),
      "Updated " + localTime(latest) + " · algorithm " + VocabScheduler.ALGORITHM_VERSION);
  }

  function updateDueBadge() {
    setText($("due-badge"), String(state.dueCount));
  }

  async function unitProgressMap(source, unit) {
    if (state.unitProgress.has(unit._id)) return state.unitProgress.get(unit._id);
    var words = wordsForUnit(source, unit);
    var map = new Map();
    var failed = false;
    try {
      var ids = words.map(function (word) { return word.word_id; });
      // Storage caps one query at 200 rows. Whole Book and large units need pages.
      for (var offset = 0; offset < ids.length; offset += 200) {
        var page = await delveta.storage.query("progress", {
          filter: {
            and: [
              { field: "dataset_id", op: "eq", value: source.dataset_id },
              { field: "word_id", op: "in", value: ids.slice(offset, offset + 200) },
            ],
          },
          limit: 200,
        });
        (page.items || []).forEach(function (row) {
          if (row.value && row.value.word_id) map.set(row.value.word_id, row.value);
        });
      }
    } catch (err) {
      failed = true;
      console.warn("unit progress read failed", err);
    }
    // A failed read is not cached: the next render retries instead of showing every
    // word as new for the rest of the session.
    if (!failed) state.unitProgress.set(unit._id, map);
    return map;
  }

  function forgetUnitProgress(unitId) {
    state.unitProgress.delete(unitId);
  }

  // ── learn view ────────────────────────────────────────────────────────────

  async function renderUnit(options) {
    var opts = options || {};
    var unit = state.unitId ? state.unitsById.get(state.unitId) : null;
    if (!unit) {
      clear($("word-list"));
      clear($("learn-stage"));
      $("learn-stage").appendChild(emptyState("No dataset is mounted.", "Import a Book Data Pack to start."));
      return;
    }
    var source = state.bySource.get(unit.dataset_id);
    setText($("list-caption"), source.title + " · " + unit.label);
    if (state.search) {
      var matches = renderSearchResults();
      var selectedMatch = state.selectedWord;
      if (
        !selectedMatch ||
        !matches.some(function (word) { return word._key === selectedMatch._key; })
      ) {
        selectedMatch = matches[0] || null;
      }
      state.selectedWord = selectedMatch;
      if (selectedMatch) {
        await renderLearnCard(selectedMatch, { noAuto: !opts.autoSearch });
      } else {
        clear($("learn-stage"));
        $("learn-stage").appendChild(emptyState(
          "No words match “" + state.search + "”.",
          "Try a different word, meaning, or example."
        ));
      }
      return;
    }
    var words = wordsForUnit(source, unit);
    var progress = await unitProgressMap(source, unit);
    if (state.view !== "learn") return;
    renderWordList(words, progress);
    var selected = state.selectedWord;
    if (
      !selected ||
      !words.some(function (word) { return word._key === selected._key; })
    ) {
      selected = words[0] || null;
    }
    state.selectedWord = selected;
    if (selected) renderLearnCard(selected);
    else {
      clear($("learn-stage"));
      $("learn-stage").appendChild(emptyState("This unit has no words.", ""));
    }
  }

  function renderWordList(words, progress) {
    var list = $("word-list");
    clear(list);
    words.forEach(function (word) {
      var value = progress.get(word.word_id);
      var status = value ? value.status || "learning" : "new";
      var item = h("li", {
        role: "button",
        tabindex: "0",
        "aria-current": state.selectedWord && state.selectedWord._key === word._key ? "true" : "false",
        dataset: { wordKey: word._key },
        onclick: function () { selectWord(word); },
        onkeydown: function (event) {
          if (event.key === "Enter" || event.key === " ") { event.preventDefault(); selectWord(word); }
        },
      }, [
        h("span", { class: "w", text: word.word }),
        h("span", { class: "dot " + status, title: statusLabel(value) }),
      ]);
      list.appendChild(item);
    });
  }

  function statusLabel(value) {
    if (!value || !value.total_reviews) return "new";
    if (value.status === "mastered") return "mastered";
    if (value.status === "relearning") return "relearning";
    return value.status || "learning";
  }

  async function selectWord(word, options) {
    state.selectedWord = word;
    state.lastAutoKey = null;
    if (options && options.syncSource) {
      var source = sourceOf(word);
      state.sourceId = word._dataset_id;
      state.unitId = word._unit_id;
      if (!options.preserveSearch) {
        state.search = "";
        $("search-input").value = "";
        $("search-clear").hidden = true;
      } else {
        $("search-clear").hidden = false;
      }
      $("book-select").value = word._dataset_id;
      populateUnits(source, word._unit_id);
      writePref("vocab4k:unit", word._unit_id);
      writePref("vocab4k:source", word._dataset_id);
    }
    bumpSelection();
    syncPlayerForCard(state.selectedWord);
    await renderUnit({ autoSearch: Boolean(options && options.userSelected) });
    if (state.view === "practice") renderPractice();
  }

  function renderSearchResults() {
    var matches = searchMatches();
    setText($("list-caption"),
      matches.length + " match" + (matches.length === 1 ? "" : "es") +
      " across " + state.sources.length + " mounted dataset" + (state.sources.length === 1 ? "" : "s"));
    var list = $("word-list");
    clear(list);
    matches.slice(0, SEARCH_LIMIT).forEach(function (word) {
      list.appendChild(h("li", {
        role: "button",
        tabindex: "0",
        "aria-current": state.selectedWord && state.selectedWord._key === word._key ? "true" : "false",
        dataset: { wordKey: word._key },
        onclick: function () {
          selectWord(word, { syncSource: true, preserveSearch: true, userSelected: true });
        },
        onkeydown: function (event) {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            selectWord(word, { syncSource: true, preserveSearch: true, userSelected: true });
          }
        },
      }, [
        h("span", { class: "w", text: word.word }),
        h("span", { class: "muted small", text: word._dataset_title + " · " + word.unit_label }),
      ]));
    });
    if (!matches.length) {
      list.appendChild(h("li", { class: "muted", text: "No words match “" + state.search + "”." }));
    }
    if (matches.length > SEARCH_LIMIT) {
      list.appendChild(h("li", { class: "muted small", text: "Showing the first " + SEARCH_LIMIT + " matches." }));
    }
    return matches;
  }

  function mediaPath(word, field) {
    var value = word[field];
    if (!value) return null;
    if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.indexOf("//") === 0) return value;
    if (word._media_base) {
      if (value.indexOf("packs/") === 0 || value.indexOf("ui/") === 0) return value;
      return word._media_base + value;
    }
    return value;
  }

  // A learn card belongs to the unit whose progress map renderUnit already read, so a
  // repaint costs no request. Search results fall back to the store, whose negative
  // cache remembers words that have no progress row yet.
  async function progressForWord(word) {
    var source = sourceOf(word);
    if (!source) return null;
    var unit = state.unitId ? state.unitsById.get(state.unitId) : null;
    if (!state.search && unit && unit.dataset_id === word._dataset_id) {
      var map = state.unitProgress.get(unit._id);
      if (map) return map.get(word.word_id) || null;
    }
    try {
      var row = await VocabStore.getProgress(source.dataset_id, word.word_id);
      return row ? row.value : null;
    } catch (err) {
      console.warn("progress read failed", err);
      return null;
    }
  }

  async function renderLearnCard(word, options) {
    var opts = options || {};
    var progress = await progressForWord(word);
    if (state.selectedWord && state.selectedWord._key !== word._key) return;
    var card = createCard(word, progress, {
      mode: "learn",
      flipped: Boolean(opts.flipped),
      onGrade: function (gradeKey, api) { return gradeInLearn(word, gradeKey, api); },
      onMarksChanged: updateFavoriteBadge,
    });
    var stage = $("learn-stage");
    clear(stage);
    stage.appendChild(card.root);
    state.activeCard = card;
    if (opts.flipped) card.setFlipped(true);
    // When the queue drives the card, it must not drive the queue: re-seating the
    // word list here would invalidate the clip that is already playing.
    if (opts.syncQueue !== false) {
      syncPlayerForCard(word);
      if (!opts.noAuto) maybeAutoPlay(word);
    }
  }

  async function gradeInLearn(word, gradeKey, api) {
    api.setBusy(true);
    var source = sourceOf(word);
    try {
      var result = await VocabStore.gradeWord(source, word, gradeKey, Date.now());
      if (api.wasDue) state.dueCount = Math.max(0, state.dueCount - 1);
      updateDueBadge();
      forgetUnitProgress(word._unit_id);
      toast("Saved · next review " + relativeDue(result.next.due_at, Date.now()));
      await renderLearnCard(word, { flipped: true, noAuto: true });
    } catch (err) {
      api.setBusy(false);
      toast(err && err.message === "ALREADY_GRADING" ? "Still saving the previous grade." : "Could not save: " + err.message);
    }
  }

  // ── card ──────────────────────────────────────────────────────────────────

  function createCard(word, progress, options) {
    var now = Date.now();
    var source = sourceOf(word);
    var card = h("article", { class: "card", "aria-label": "Vocabulary card" });
    var inner = h("div", { class: "card-inner" });
    var front = h("div", { class: "card-face card-front" });
    var back = h("div", { class: "card-face card-back" });
    var marks = markSnapshot(word);
    var marksRows = [];
    var noteParts = null;
    var noteEditing = false;
    var noteSaving = false;
    var marksSaving = false;

    // front -----------------------------------------------------------------
    var imageWrap = h("div", { class: "image-wrap" });
    var img = h("img", { alt: "Vocabulary illustration", loading: "eager" });
    var fallback = h("div", { class: "image-fallback", text: "Image not available" });
    fallback.hidden = true;
    img.addEventListener("error", function () {
      img.hidden = true;
      fallback.hidden = false;
    });
    imageWrap.appendChild(img);
    imageWrap.appendChild(fallback);
    VocabMedia.setImage(img, mediaPath(word, "image")).catch(function () {
      img.hidden = true;
      fallback.hidden = false;
    });

    var flipButton = h("button", { type: "button", class: "primary", text: "Show meaning" });
    var imagesButton = h("button", {
      type: "button",
      class: "ghost",
      text: "Images",
      title: "Show web images for this word",
      onclick: function () {
        if (!window.VocabImagePopup) {
          toast("Image search is unavailable.");
          return;
        }
        VocabImagePopup.open(word, {
          notify: toast,
          // Saving or removing a picture changes the files behind this card, so the
          // board is rebuilt as soon as the popup writes one.
          onImagesChanged: function () { rerenderActiveCard(); },
          openExternal: function (value) {
            if (window.VocabGoogleImages) {
              VocabGoogleImages.open(value, { copyText: copyText, notify: toast });
            } else {
              toast("Image search is unavailable.");
            }
          },
        });
      },
    });
    var frontWord = h("h2", { text: word.word });
    var frontCopyWord = makeCopyButton("Copy word", "Word copied.", function () { return word.word; });
    var frontReveal = h("button", {
      type: "button",
      class: "reveal",
      text: "Reveal word",
      onclick: function () {
        setReveal("word", !state.revealWord);
        applyVisibility();
      },
    });
    front.appendChild(h("div", { class: "card-head" }, [
      h("span", { class: "unit-chip", text: word.unit_label }),
      h("span", { class: "unit-chip", text: source ? source.title : word._dataset_title }),
    ]));
    front.appendChild(h("div", { class: "word-row" }, [
      frontWord,
      frontCopyWord,
      frontReveal,
    ]));
    front.appendChild(h("p", { class: "ipa", text: formatIpa(word.ipa) }));
    front.appendChild(imageWrap);
    front.appendChild(buildMarksRow());

    // The example sentence sits on the image side too: the word audio is followed by
    // the example audio, and the sentence must be readable while it plays. The same
    // Word/Example visibility settings drive both faces.
    var frontExampleEn = h("p", { class: "en", text: word.example });
    var frontCopyExample = makeCopyButton("Copy example", "Example copied.", function () { return word.example; });
    var frontExampleZh = h("p", { class: "zh", text: word.example_zh });
    var frontExampleNote = h("p", { class: "example-hidden-note", text: "Example hidden." });
    var frontExampleReveal = h("button", {
      type: "button",
      class: "reveal",
      text: "Reveal example",
      onclick: function () {
        setReveal("example", !state.revealExample);
        applyVisibility();
      },
    });
    var frontExampleBox = h("div", { class: "example front-example" }, [
      h("span", { class: "label", text: "Example" }),
      h("div", { class: "example-copy-line" }, [frontExampleEn, frontCopyExample]),
      frontExampleZh,
      frontExampleNote,
      frontExampleReveal,
    ]);
    front.appendChild(frontExampleBox);

    front.appendChild(h("div", { class: "card-actions" }, [
      flipButton,
      imagesButton,
    ]));
    front.appendChild(h("p", { class: "muted small", text: "Space flips the card · 1–4 grades it · use the player below." }));

    // back ------------------------------------------------------------------
    var langButtons = ["en", "zh", "both"].map(function (lang) {
      return h("button", {
        type: "button",
        class: state.lang === lang ? "is-active" : "",
        text: lang === "en" ? "EN" : lang === "zh" ? "中文" : "EN+中",
        onclick: function () {
          setLang(lang);
          langButtons.forEach(function (button) {
            button.classList.toggle("is-active", button.dataset.lang === lang);
          });
        },
        dataset: { lang: lang },
      });
    });
    var meaningEn = h("p", { class: "meaning-en", text: word.meaning });
    var meaningZh = h("p", { class: "meaning-zh", text: word.meaning_zh });
    var exampleEn = h("p", { class: "en", text: word.example });
    var backCopyExample = makeCopyButton("Copy example", "Example copied.", function () { return word.example; });
    var exampleZh = h("p", { class: "zh", text: word.example_zh });
    var exampleNote = h("p", { class: "example-hidden-note", text: "Example hidden." });
    var exampleReveal = h("button", {
      type: "button",
      class: "reveal",
      text: "Reveal example",
      onclick: function () {
        setReveal("example", !state.revealExample);
        applyVisibility();
      },
    });
    var backWord = h("h2", { text: word.word });
    var backCopyWord = makeCopyButton("Copy word", "Word copied.", function () { return word.word; });
    var backReveal = h("button", {
      type: "button",
      class: "reveal",
      text: "Reveal word",
      onclick: function () {
        setReveal("word", !state.revealWord);
        applyVisibility();
      },
    });

    var statusLine = h("p", { class: "status-line" });
    var grades = h("div", { class: "grades" });
    var gradeButtons = {};

    ["again", "hard", "good", "easy"].forEach(function (gradeKey) {
      var preview;
      try {
        preview = VocabScheduler.schedule(progress, gradeKey, now);
      } catch (err) {
        preview = null;
      }
      var label = gradeKey.charAt(0).toUpperCase() + gradeKey.slice(1);
      var button = h("button", {
        type: "button",
        class: "grade " + gradeKey,
        onclick: function () { onGradeClick(gradeKey); },
      }, [
        h("span", { text: label }),
        h("small", { text: preview ? VocabScheduler.describeInterval(preview.interval_days) : "" }),
      ]);
      gradeButtons[gradeKey] = button;
      grades.appendChild(button);
    });

    back.appendChild(h("div", { class: "card-head" }, [
      h("span", { class: "unit-chip", text: word.unit_label }),
      h("span", { class: "lang-toggle" }, langButtons),
    ]));
    back.appendChild(h("div", { class: "word-row" }, [
      backWord,
      backCopyWord,
      backReveal,
    ]));
    back.appendChild(buildMarksRow());
    back.appendChild(h("div", { class: "meaning-block" }, [
      h("span", { class: "label", text: "Meaning" }),
      meaningEn,
      meaningZh,
    ]));
    var exampleBox = h("div", { class: "example" }, [
      h("span", { class: "label", text: "Example" }),
      h("div", { class: "example-copy-line" }, [exampleEn, backCopyExample]),
      exampleZh,
      exampleNote,
      exampleReveal,
    ]);
    back.appendChild(exampleBox);
    back.appendChild(buildNoteBlock());
    back.appendChild(statusLine);
    back.appendChild(grades);
    back.appendChild(h("div", { class: "card-actions" }, [
      h("button", {
        type: "button",
        class: "ghost",
        text: "Back to the image",
        onclick: function () { card.setFlipped(false); },
      }),
    ]));

    inner.appendChild(front);
    inner.appendChild(back);
    card.appendChild(inner);

    // ── rating, tags and the per-word note ─────────────────────────────────
    // Both faces carry the same rating row. A click rates the word; rating a word
    // that was not a favorite yet asks for tags, which is the only moment the tag
    // dialog is opened automatically.

    function notifyMarks() {
      if (typeof options.onMarksChanged !== "function") return;
      try { options.onMarksChanged(word); } catch (err) { console.warn("marks notification failed", err); }
    }

    function buildMarksRow() {
      var starButtons = [];
      var starsEl = h("div", { class: "star-buttons", role: "group", "aria-label": "Star rating" });
      for (var index = 1; index <= 5; index += 1) {
        (function (value) {
          starButtons.push(h("button", {
            type: "button",
            class: "star",
            text: "☆",
            title: value + (value === 1 ? " star" : " stars"),
            "aria-label": "Rate " + value + (value === 1 ? " star" : " stars"),
            onclick: function () { rateWord(value); },
          }));
        })(index);
      }
      starButtons.forEach(function (button) { starsEl.appendChild(button); });
      var tagsEl = h("span", { class: "card-tags" });
      var row = h("div", { class: "marks-row" }, [
        h("span", { class: "marks-label", text: "Rating" }),
        starsEl,
        tagsEl,
        h("button", {
          type: "button",
          class: "reveal",
          text: "Tags",
          onclick: function () {
            openTagDialog(word).then(function (saved) {
              if (!saved) return;
              refreshMarks();
              notifyMarks();
            });
          },
        }),
      ]);
      marksRows.push({ stars: starButtons, tags: tagsEl });
      return row;
    }

    function rateWord(value) {
      if (marksSaving) return;
      var before = markSnapshot(word).stars;
      var target = before === value ? 0 : value;
      marksSaving = true;
      card.classList.add("is-saving-marks");
      VocabWordMarks.setStars(word, target).then(function () {
        marksSaving = false;
        card.classList.remove("is-saving-marks");
        refreshMarks();
        notifyMarks();
        if (before === 0 && target >= 1) {
          return openTagDialog(word).then(function (saved) {
            if (!saved) return;
            refreshMarks();
            notifyMarks();
          });
        }
        return null;
      }).catch(function (err) {
        marksSaving = false;
        card.classList.remove("is-saving-marks");
        toast("Could not save the rating: " + (err && err.message ? err.message : err));
      });
    }

    function buildNoteBlock() {
      var view = h("div", { class: "note-view" });
      var editButton = h("button", {
        type: "button",
        class: "reveal",
        text: "Add note",
        onclick: function () { startNoteEdit(); },
      });
      var textarea = h("textarea", {
        class: "note-input",
        rows: "6",
        "aria-label": "Note in Markdown",
        placeholder: "Markdown: **bold**, lists, `code`, links.",
      });
      var editor = h("div", { class: "note-editor", hidden: true }, [
        textarea,
        h("div", { class: "row" }, [
          h("button", { type: "button", class: "primary", text: "Save note", onclick: function () { saveNoteEdit(); } }),
          h("button", {
            type: "button",
            class: "ghost",
            text: "Cancel",
            onclick: function () { cancelNoteEdit(); },
          }),
        ]),
      ]);
      var block = h("div", { class: "notes-block is-empty" }, [
        h("div", { class: "note-head" }, [
          h("span", { class: "label", text: "Note" }),
          editButton,
        ]),
        view,
        editor,
      ]);
      noteParts = {
        block: block,
        view: view,
        editor: editor,
        textarea: textarea,
        editButton: editButton,
      };
      return block;
    }

    function refreshNote() {
      if (!noteParts) return;
      var hasContent = VocabWordMarks.hasNote(marks.note_md);
      noteParts.view.innerHTML = hasContent ? VocabNoteMarkdown.render(marks.note_md) : "";
      noteParts.view.hidden = !hasContent || noteEditing;
      noteParts.editor.hidden = !noteEditing;
      noteParts.editButton.hidden = noteEditing;
      noteParts.editButton.textContent = hasContent ? "Edit" : "Add note";
      noteParts.block.classList.toggle("is-empty", !hasContent && !noteEditing);
    }

    function startNoteEdit() {
      noteEditing = true;
      noteParts.textarea.value = marks.note_md;
      refreshNote();
      noteParts.textarea.focus();
    }

    function cancelNoteEdit() {
      noteEditing = false;
      refreshNote();
    }

    function saveNoteEdit() {
      if (noteSaving) return;
      noteSaving = true;
      var value = noteParts.textarea.value;
      VocabWordMarks.setNote(word, value).then(function () {
        noteSaving = false;
        noteEditing = false;
        refreshMarks();
        notifyMarks();
        toast(VocabWordMarks.hasNote(value) ? "Note saved." : "Note removed.");
      }).catch(function (err) {
        noteSaving = false;
        toast("Could not save the note: " + (err && err.message ? err.message : err));
      });
    }

    function refreshMarks() {
      marks = markSnapshot(word);
      marksRows.forEach(function (row) {
        row.stars.forEach(function (button, index) {
          var value = index + 1;
          var filled = value <= marks.stars;
          button.textContent = filled ? "★" : "☆";
          button.classList.toggle("is-on", filled);
          button.setAttribute("aria-pressed", value === marks.stars ? "true" : "false");
        });
        clear(row.tags);
        marks.tags.forEach(function (tag) {
          row.tags.appendChild(h("span", { class: "tag-chip", text: tag }));
        });
      });
      refreshNote();
    }

    function applyLang() {
      // The Chinese setting is a hard gate: when it is off, English is always shown
      // so the card can never end up blank.
      var chinese = state.cardSettings.chinese_visibility !== "hide";
      var showEn = state.lang !== "zh" || !chinese;
      var showZh = state.lang !== "en" && chinese;
      meaningEn.hidden = !showEn;
      exampleEn.hidden = !showEn;
      frontExampleEn.hidden = !showEn;
      meaningZh.hidden = !showZh;
      exampleZh.hidden = !showZh;
      frontExampleZh.hidden = !showZh;
    }

    // The example's target word is highlighted in the list's accent colour; while the
    // word is hidden the same sentence is shown with the word masked and no highlight.
    function renderExample(node, text, showExample, showWord) {
      node.textContent = "";
      if (!showExample) return;
      if (!showWord) {
        node.textContent = VocabCardSettings.maskSentence(text || "", word.word);
        return;
      }
      VocabCardSettings.splitMatches(text || "", word.word).forEach(function (segment) {
        if (!segment.hit) {
          node.appendChild(document.createTextNode(segment.text));
          return;
        }
        var mark = document.createElement("mark");
        mark.className = "example-hit";
        mark.textContent = segment.text;
        node.appendChild(mark);
      });
    }

    function applyVisibility() {
      var wordHidden = state.cardSettings.word_visibility === "hide";
      var exampleHidden = state.cardSettings.example_visibility === "hide";
      var showWord = !wordHidden || state.revealWord;
      var showExample = !exampleHidden || state.revealExample;

      card.setAttribute("aria-label", wordHidden ? "Vocabulary card" : word.word);
      img.setAttribute("alt", wordHidden ? "Vocabulary illustration" : word.word);

      frontWord.textContent = showWord ? word.word : VocabCardSettings.MASK;
      backWord.textContent = showWord ? word.word : VocabCardSettings.MASK;
      frontWord.classList.toggle("masked", !showWord);
      backWord.classList.toggle("masked", !showWord);
      frontReveal.hidden = !wordHidden;
      backReveal.hidden = !wordHidden;
      frontCopyWord.hidden = !showWord;
      backCopyWord.hidden = !showWord;
      // The search term is the word itself, so the button follows the same Hide-word
      // rule as the copy controls instead of leaking the masked word.
      imagesButton.hidden = !showWord;
      frontReveal.textContent = state.revealWord ? "Hide word" : "Reveal word";
      backReveal.textContent = state.revealWord ? "Hide word" : "Reveal word";
      frontReveal.setAttribute("aria-expanded", state.revealWord ? "true" : "false");
      backReveal.setAttribute("aria-expanded", state.revealWord ? "true" : "false");

      renderExample(exampleEn, word.example, showExample, showWord);
      renderExample(exampleZh, word.example_zh, showExample, showWord);
      exampleBox.classList.toggle("is-hidden", !showExample);
      exampleNote.hidden = showExample;
      exampleReveal.hidden = !exampleHidden;
      backCopyExample.hidden = !showExample;
      exampleReveal.textContent = state.revealExample ? "Hide example" : "Reveal example";
      exampleReveal.setAttribute("aria-expanded", state.revealExample ? "true" : "false");

      renderExample(frontExampleEn, word.example, showExample, showWord);
      renderExample(frontExampleZh, word.example_zh, showExample, showWord);
      frontExampleBox.classList.toggle("is-hidden", !showExample);
      frontExampleNote.hidden = showExample;
      frontExampleReveal.hidden = !exampleHidden;
      frontCopyExample.hidden = !showExample;
      frontExampleReveal.textContent = state.revealExample ? "Hide example" : "Reveal example";
      frontExampleReveal.setAttribute("aria-expanded", state.revealExample ? "true" : "false");
    }

    refreshMarks();
    applyLang();
    applyVisibility();

    function setStatus(value) {
      if (!value || !value.total_reviews) {
        statusLine.textContent = "New word · not studied yet";
        return;
      }
      statusLine.textContent =
        statusLabel(value) + " · " + relativeDue(value.due_at, Date.now()) +
        " · ease " + Number(value.ease).toFixed(2) +
        " · " + Number(value.total_reviews) + " reviews" +
        (Number(value.lapses) ? " · " + value.lapses + " lapses" : "");
    }
    setStatus(progress);

    var busy = false;
    var api = {
      wasDue: Boolean(progress && VocabScheduler.isDue(progress, now)),
      setBusy: function (value) {
        busy = value;
        Object.keys(gradeButtons).forEach(function (key) { gradeButtons[key].disabled = value; });
      },
      progress: progress,
    };

    function onGradeClick(gradeKey) {
      if (busy) return;
      api.setBusy(true);
      Promise.resolve(options.onGrade(gradeKey, api)).catch(function (err) {
        api.setBusy(false);
        toast("Could not grade: " + (err && err.message ? err.message : err));
      });
    }

    card.setFlipped = function (value) {
      card.classList.toggle("is-flipped", value);
      front.setAttribute("aria-hidden", value ? "true" : "false");
      back.setAttribute("aria-hidden", value ? "false" : "true");
    };
    card.setFlipped(false);
    flipButton.addEventListener("click", function () { card.setFlipped(true); });

    // Saved web images share the illustration area as a grid: the packaged image keeps
    // the first cell and the saved images fill the rest. With no saved images the card
    // keeps the single illustration exactly as before.
    function applySavedImages() {
      if (!window.VocabWordImages || typeof VocabWordImages.load !== "function") return;
      var pending;
      try {
        pending = VocabWordImages.load(word);
      } catch (err) {
        return;
      }
      Promise.resolve(pending).then(function (result) {
        if (!card.isConnected) return;
        var entries = (result && result.entries) || [];
        if (!entries.length) return;
        // Measure the single illustration before the saved pictures join the layout.
        // Each board row then keeps that height, and the clamp keeps the two-row
        // board inside the intended 500-580 px while the card front scrolls.
        var tileHeight = Math.max(
          250,
          Math.min(290, imageWrap.getBoundingClientRect().height || 0)
        );
        var saved = 0;
        entries.slice(0, 3).forEach(function (entry, index) {
          if (!entry || !entry.item || typeof entry.item.src !== "string") return;
          var savedImg = h("img", {
            src: entry.item.src,
            alt: "Saved image " + (index + 1) + " for " + word.word,
            loading: "lazy",
          });
          savedImg.referrerPolicy = "no-referrer";
          imageWrap.appendChild(savedImg);
          saved += 1;
        });
        if (!saved) return;
        // Two columns: the packaged image fills the first cell and the saved pictures
        // fill the rest, so three saved pictures complete a 2x2 board. A word with
        // no saved pictures never reaches this branch and keeps its single image.
        imageWrap.style.setProperty("--grid-tile-height", tileHeight + "px");
        imageWrap.classList.add("is-grid");
        front.classList.add("has-saved-images");
      }).catch(function () {
        // Keep the card as it is when the saved images cannot be read.
      });
    }
    applySavedImages();

    return {
      root: card,
      setFlipped: card.setFlipped,
      gradeButtons: gradeButtons,
      statusLine: statusLine,
      setStatus: setStatus,
      refreshMarks: refreshMarks,
      api: api,
      word: word,
    };
  }

  function setLang(lang) {
    state.lang = lang;
    writePref("vocab4k:lang", lang);
    if (state.activeCard) {
      if (state.view === "review") renderReviewCard();
      else if (state.view === "favorites" && favoriteWord()) {
        renderFavoriteCard(favoriteWord(), { flipped: true, noAuto: true, syncQueue: false });
      } else if (state.selectedWord) {
        renderLearnCard(state.selectedWord, { flipped: true, noAuto: true });
      }
    }
  }

  // ── favorites, rating and the tag dialog ─────────────────────────────────
  //
  // A favorite is a `word_marks` row with at least one star. Tags and the note
  // live on the same row, so there is no separate tag collection to keep in sync.
  // The list only shows words that are still mounted: a mark for a deleted pack
  // stays stored and relinks when the same dataset is imported again.

  function markSnapshot(word) {
    var stored = VocabWordMarks.get(VocabWordMarks.keyOf(word));
    return stored || VocabWordMarks.blankMark(word);
  }

  function favoriteMarks() {
    return VocabWordMarks.all().filter(function (row) {
      return VocabFavoritesModel.isFavorite(row) && state.byKey.has(row.word_key);
    });
  }

  function favoriteWord() {
    return state.favoritesKey ? state.byKey.get(state.favoritesKey) || null : null;
  }

  function currentFavoriteRows() {
    return VocabFavoritesModel.filterRows(favoriteMarks(), {
      stars: state.favoritesStar,
      tag: state.favoritesTag,
    });
  }

  function currentFavoriteGroups() {
    var rows = currentFavoriteRows();
    if (state.favoritesGroup === "tags") {
      return VocabFavoritesModel.groupByTags(rows, state.favoritesSort);
    }
    var groups = VocabFavoritesModel.groupByStars(rows);
    if (state.favoritesSort === "stars_asc") groups = groups.slice().reverse();
    return groups;
  }

  function currentFavoriteWords() {
    return VocabFavoritesModel.playbackRows(currentFavoriteGroups()).map(function (row) {
      return state.byKey.get(row.word_key);
    }).filter(Boolean);
  }

  function updateFavoriteBadge() {
    setText($("favorite-count"), String(favoriteMarks().length));
  }

  async function loadMarks() {
    try {
      await VocabWordMarks.loadAll();
      state.marksLoaded = true;
    } catch (err) {
      toast("Could not load favorites: " + (err && err.message ? err.message : err));
    }
    updateFavoriteBadge();
  }

  function syncFavoriteTagOptions() {
    var select = $("favorites-tag");
    if (!select) return;
    var names = VocabFavoritesModel.tagNames(favoriteMarks());
    clear(select);
    select.appendChild(h("option", { value: "", text: "All tags" }));
    names.forEach(function (name) {
      select.appendChild(h("option", { value: name, text: name }));
    });
    if (state.favoritesTag && names.indexOf(state.favoritesTag) < 0) state.favoritesTag = "";
    select.value = state.favoritesTag;
  }

  function favoriteFilterSummary(shown, total) {
    var parts = [shown + (shown === 1 ? " word" : " words")];
    if (state.favoritesStar) parts.push(state.favoritesStar + "★ only");
    if (state.favoritesTag) parts.push("tag “" + state.favoritesTag + "”");
    if (shown !== total) parts.push(total + " favorite" + (total === 1 ? "" : "s") + " total");
    return parts.join(" · ");
  }

  function renderFavoritesList() {
    syncFavoriteTagOptions();
    var list = $("favorites-list");
    clear(list);
    var groups = currentFavoriteGroups();
    var total = favoriteMarks().length;
    var shown = VocabFavoritesModel.playbackRows(groups).length;
    setText($("favorites-caption"), favoriteFilterSummary(shown, total));
    updateFavoriteBadge();
    if (!groups.length) {
      list.appendChild(h("div", { class: "empty" }, [
        h("h3", { text: total ? "No favorites match these filters." : "No favorites yet." }),
        h("p", {
          class: "muted small",
          text: total
            ? "Clear the star or tag filter to see the rest."
            : "Rate a word on its card to keep it here.",
        }),
      ]));
      return;
    }
    groups.forEach(function (group) {
      var clickable = Boolean(group.stars) || Boolean(group.tag);
      list.appendChild(h("h3", {
        class: "fav-group" + (clickable ? " is-clickable" : ""),
        role: clickable ? "button" : null,
        tabindex: clickable ? "0" : null,
        title: clickable ? "Filter by this group" : null,
        onclick: clickable ? function () { applyFavoriteGroup(group); } : null,
        onkeydown: clickable ? function (event) {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            applyFavoriteGroup(group);
          }
        } : null,
      }, [
        h("span", { text: group.label }),
        h("span", { text: String(group.rows.length) }),
      ]));
      group.rows.forEach(function (row) {
        var word = state.byKey.get(row.word_key);
        if (word) list.appendChild(favoriteRowNode(word, row));
      });
    });
    markSelectedInFavoritesList(favoriteWord());
  }

  function favoriteRowNode(word, row) {
    var tags = VocabFavoritesModel.tagsOf(row);
    return h("div", {
      class: "fav-row",
      role: "button",
      tabindex: "0",
      "aria-current": state.favoritesKey === row.word_key ? "true" : "false",
      dataset: { wordKey: row.word_key },
      onclick: function () { selectFavorite(word); },
      onkeydown: function (event) {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          selectFavorite(word);
        }
      },
    }, [
      h("span", {
        class: "fav-stars",
        text: VocabFavoritesModel.starString(row.stars),
        title: row.stars + (row.stars === 1 ? " star" : " stars"),
      }),
      h("div", { class: "fav-main" }, [
        h("span", { class: "w", text: word.word }),
        h("span", { class: "muted small fav-meaning", text: word.meaning || "" }),
      ]),
      h("div", { class: "fav-tags" }, tags.slice(0, 3).map(function (tag) {
        return h("span", { class: "tag-chip", text: tag });
      })),
    ]);
  }

  // A group header doubles as a filter: a star header pins that rating, a tag
  // header pins that tag. Clicking the same header again clears the filter.
  function applyFavoriteGroup(group) {
    if (group.stars) {
      state.favoritesStar = state.favoritesStar === group.stars ? 0 : group.stars;
      $("favorites-stars").value = String(state.favoritesStar);
    } else if (group.tag) {
      state.favoritesTag = state.favoritesTag === group.tag ? "" : group.tag;
    }
    renderFavorites();
  }

  function markSelectedInFavoritesList(word) {
    var list = $("favorites-list");
    if (!list) return;
    var match = null;
    Array.prototype.forEach.call(list.querySelectorAll(".fav-row"), function (item) {
      var current = Boolean(word) && item.getAttribute("data-word-key") === word._key;
      item.setAttribute("aria-current", current ? "true" : "false");
      if (current) match = item;
    });
    if (match) {
      var listRect = list.getBoundingClientRect();
      var itemRect = match.getBoundingClientRect();
      if (itemRect.top < listRect.top || itemRect.bottom > listRect.bottom) {
        list.scrollTop += itemRect.top - listRect.top;
      }
    }
  }

  function selectFavorite(word) {
    if (!word) return;
    bumpSelection();
    state.favoritesKey = word._key;
    markSelectedInFavoritesList(word);
    renderFavoriteCard(word).catch(function (err) {
      toast("Could not open the card: " + (err && err.message ? err.message : err));
    });
  }

  async function renderFavoriteCard(word, options) {
    var opts = options || {};
    var progress = null;
    try {
      var row = await VocabStore.getProgress(sourceOf(word).dataset_id, word.word_id);
      progress = row ? row.value : null;
    } catch (err) {
      console.warn("progress read failed", err);
    }
    if (state.view !== "favorites" || state.favoritesKey !== word._key) return;
    var card = createCard(word, progress, {
      mode: "favorites",
      flipped: Boolean(opts.flipped),
      onGrade: function (gradeKey, api) { return gradeInFavorites(word, gradeKey, api); },
      onMarksChanged: function () {
        updateFavoriteBadge();
        if (state.view === "favorites") renderFavoritesList();
      },
    });
    var stage = $("favorites-stage");
    clear(stage);
    stage.appendChild(card.root);
    state.activeCard = card;
    if (opts.flipped) card.setFlipped(true);
    // The list on screen is the queue: a filter change re-seats it immediately instead
    // of letting the previous selection keep playing.
    if (opts.syncQueue !== false) syncPlayerForCard(word);
  }

  async function gradeInFavorites(word, gradeKey, api) {
    api.setBusy(true);
    try {
      var result = await VocabStore.gradeWord(sourceOf(word), word, gradeKey, Date.now());
      if (api.wasDue) state.dueCount = Math.max(0, state.dueCount - 1);
      updateDueBadge();
      forgetUnitProgress(word._unit_id);
      toast("Saved · next review " + relativeDue(result.next.due_at, Date.now()));
      await renderFavoriteCard(word, { flipped: true, noAuto: true, syncQueue: false });
    } catch (err) {
      api.setBusy(false);
      toast(err && err.message === "ALREADY_GRADING"
        ? "Still saving the previous grade."
        : "Could not save: " + (err && err.message ? err.message : err));
    }
  }

  async function renderFavorites() {
    if (!state.marksLoaded) await loadMarks();
    // A filter or sort change redraws the list; that list becomes the queue.
    bumpSelection();
    renderFavoritesList();
    var words = currentFavoriteWords();
    var selected = favoriteWord();
    if (!selected || !words.some(function (word) { return word._key === selected._key; })) {
      selected = words[0] || null;
      state.favoritesKey = selected ? selected._key : null;
    }
    if (selected) {
      await renderFavoriteCard(selected);
    } else {
      state.activeCard = null;
      var stage = $("favorites-stage");
      clear(stage);
      stage.appendChild(emptyState(
        "No favorites in this view.",
        favoriteMarks().length
          ? "Clear the filters to see your favorites."
          : "Rate a word on its card to add it here."
      ));
      if (player) player.clear();
    }
    markSelectedInFavoritesList(selected);
  }

  // Playback follows the list as it is drawn: groups top to bottom, and a word in
  // several tags plays once, at its first group.
  function playFavorites() {
    if (!player) return;
    var words = currentFavoriteWords();
    if (!words.length) {
      toast("There is nothing to play in this list.");
      return;
    }
    bumpSelection();
    state.favoritesKey = words[0]._key;
    renderFavoritesList();
    renderFavoriteCard(words[0], { syncQueue: false, noAuto: true }).catch(function (err) {
      toast("Could not open the card: " + (err && err.message ? err.message : err));
    });
    state.queueKeys = new Set(words.map(function (item) { return item._key; }));
    state.playerEpoch = state.selectionEpoch;
    player.setWords(words, words[0]._key, { autoplay: true });
  }

  // ── tag dialog ────────────────────────────────────────────────────────────

  var tagDialog = { word: null, selected: [], resolve: null };

  function openTagDialog(word) {
    return new Promise(function (resolve) {
      if (!word) { resolve(false); return; }
      if (tagDialog.resolve) tagDialog.resolve(false);
      var mark = VocabWordMarks.get(VocabWordMarks.keyOf(word));
      tagDialog.word = word;
      tagDialog.selected = mark ? mark.tags.slice() : [];
      tagDialog.resolve = resolve;
      setText($("tag-dialog-word"), word.word);
      $("tag-new-input").value = "";
      renderTagChoices();
      var dialog = $("tag-dialog");
      if (typeof dialog.showModal === "function") {
        if (!dialog.open) dialog.showModal();
      } else {
        dialog.setAttribute("open", "");
      }
    });
  }

  function renderTagChoices() {
    var box = $("tag-dialog-tags");
    clear(box);
    var names = VocabFavoritesModel.tagNames(VocabWordMarks.all());
    if (!names.length) {
      box.appendChild(h("span", { class: "muted small", text: "No tags yet. Type one below." }));
      return;
    }
    names.forEach(function (name) {
      var active = tagDialog.selected.indexOf(name) >= 0;
      box.appendChild(h("button", {
        type: "button",
        class: "tag-choice" + (active ? " is-active" : ""),
        "aria-pressed": active ? "true" : "false",
        text: name,
        onclick: function () { toggleTagChoice(name); },
      }));
    });
  }

  function toggleTagChoice(name) {
    var index = tagDialog.selected.indexOf(name);
    if (index >= 0) tagDialog.selected.splice(index, 1);
    else tagDialog.selected.push(name);
    renderTagChoices();
  }

  function addTagFromInput() {
    var name = VocabWordMarks.normalizeTagName($("tag-new-input").value);
    if (!name) { $("tag-new-input").focus(); return; }
    if (tagDialog.selected.indexOf(name) < 0) {
      if (tagDialog.selected.length >= VocabWordMarks.MAX_TAGS) {
        toast("Up to " + VocabWordMarks.MAX_TAGS + " tags per word.");
        return;
      }
      tagDialog.selected.push(name);
    }
    $("tag-new-input").value = "";
    renderTagChoices();
  }

  function closeTagDialog(saved) {
    var dialog = $("tag-dialog");
    if (dialog.open) dialog.close();
    else dialog.removeAttribute("open");
    var resolve = tagDialog.resolve;
    tagDialog.word = null;
    tagDialog.selected = [];
    tagDialog.resolve = null;
    if (resolve) resolve(Boolean(saved));
  }

  async function saveTagDialog() {
    var word = tagDialog.word;
    if (!word) return;
    var selected = tagDialog.selected.slice();
    try {
      await VocabWordMarks.setTags(word, selected);
      closeTagDialog(true);
      toast(selected.length ? "Tags updated." : "Tags cleared.");
      updateFavoriteBadge();
      if (state.view === "favorites") renderFavoritesList();
      else if (state.activeCard && state.activeCard.refreshMarks) state.activeCard.refreshMarks();
    } catch (err) {
      toast("Could not save tags: " + (err && err.message ? err.message : err));
    }
  }

  // Reveal is a user preference, not a per-card state: revealing a masked word or
  // example once keeps it revealed for every following card until it is hidden again.
  function setReveal(field, value) {
    if (field === "example") {
      state.revealExample = Boolean(value);
      writePref("vocab4k:reveal-example", state.revealExample ? "1" : "0");
    } else {
      state.revealWord = Boolean(value);
      writePref("vocab4k:reveal-word", state.revealWord ? "1" : "0");
    }
  }

  function syncCardSettingControls() {
    if ($("word-visibility")) $("word-visibility").value = state.cardSettings.word_visibility;
    if ($("example-visibility")) $("example-visibility").value = state.cardSettings.example_visibility;
    if ($("chinese-visibility")) $("chinese-visibility").value = state.cardSettings.chinese_visibility;
    if ($("player-image")) $("player-image").value = state.cardSettings.image_visibility;
  }

  async function loadCardSettings() {
    if (window.VocabCardSettings) {
      state.cardSettings = await VocabCardSettings.load();
    }
    syncCardSettingControls();
  }

  // Card settings sit behind a small gear in the header. The popover is non-modal, so
  // the word list stays usable while it is open; outside clicks and Escape close it.
  function placeSettingsPanel() {
    var panel = $("settings-panel");
    var toggle = $("settings-toggle");
    if (!panel || !toggle) return;
    var anchor = toggle.getBoundingClientRect();
    var width = panel.offsetWidth || 340;
    var left = Math.max(8, Math.min(anchor.right - width, window.innerWidth - width - 8));
    panel.style.left = Math.round(left) + "px";
    panel.style.top = Math.round(anchor.bottom + 8) + "px";
  }

  function setSettingsOpen(open) {
    var panel = $("settings-panel");
    var toggle = $("settings-toggle");
    if (!panel || !toggle) return;
    panel.hidden = !open;
    toggle.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) placeSettingsPanel();
  }

  function settingsOpen() {
    var panel = $("settings-panel");
    return Boolean(panel && !panel.hidden);
  }

  function rerenderActiveCard() {
    if (!state.activeCard) {
      if (player) updatePlayerUI(player.snapshot());
      return;
    }
    var flipped = state.activeCard.root.classList.contains("is-flipped");
    if (state.view === "review") {
      renderReviewCard({ noAuto: true, flipped: flipped });
    } else if (state.view === "favorites") {
      if (favoriteWord()) {
        renderFavoriteCard(favoriteWord(), { flipped: flipped, noAuto: true, syncQueue: false });
      }
    } else if (state.selectedWord) {
      renderLearnCard(state.selectedWord, { flipped: flipped, noAuto: true });
    }
  }

  function changeCardSetting(field, value) {
    var next = Object.assign({}, state.cardSettings);
    next[field] = value;
    state.cardSettings = VocabCardSettings.normalize(next);
    if (field === "word_visibility" && state.cardSettings.word_visibility === "hide") {
      setReveal("word", false);
    }
    if (field === "example_visibility" && state.cardSettings.example_visibility === "hide") {
      setReveal("example", false);
    }
    // "Chinese: Show" would do nothing if the language toggle were still on EN, so
    // showing Chinese switches the card to both languages.
    if (field === "chinese_visibility" && state.cardSettings.chinese_visibility === "show") {
      state.lang = "both";
      writePref("vocab4k:lang", "both");
    }
    syncCardSettingControls();
    VocabCardSettings.save(state.cardSettings).catch(function (err) {
      toast("Could not save card settings: " + (err && err.message ? err.message : err));
    });
    rerenderActiveCard();
  }

  function applySavedPreferences() {
    var lang = readPref("vocab4k:lang", "both");
    if (lang === "en" || lang === "zh" || lang === "both") state.lang = lang;
    var auto = readPref("vocab4k:auto", "1");
    state.autoAudio = auto !== "0";
    $("auto-audio").checked = state.autoAudio;
    state.revealWord = readPref("vocab4k:reveal-word", "0") === "1";
    state.revealExample = readPref("vocab4k:reveal-example", "0") === "1";
    applyPlaybackSpeed(readPref("vocab4k:speed", "1"));
    syncCardSettingControls();
  }

  // ── audio ─────────────────────────────────────────────────────────────────

  function audioPath(word, type) {
    return mediaPath(word, type === "example" ? "audio_example" : "audio_word");
  }

  function formatClock(seconds) {
    var value = Number(seconds);
    if (!Number.isFinite(value) || value < 0) return "0:00";
    var whole = Math.floor(value);
    var minutes = Math.floor(whole / 60);
    var rest = whole % 60;
    return minutes + ":" + (rest < 10 ? "0" : "") + rest;
  }

  function queueWordsForCard(word) {
    if (state.view === "favorites") {
      var favorites = currentFavoriteWords();
      if (word && !favorites.some(function (item) { return item._key === word._key; })) {
        favorites = [word].concat(favorites);
      }
      return favorites;
    }
    if (state.view === "review" && state.session) {
      var remaining = state.session.queue.slice(state.session.cursor);
      return remaining.map(function (key) { return state.byKey.get(key); }).filter(Boolean);
    }
    if (state.search) return searchMatches().slice(0, SEARCH_LIMIT);
    var unit = state.unitId ? state.unitsById.get(state.unitId) : null;
    var source = unit ? state.bySource.get(unit.dataset_id) : sourceOf(word);
    if (!unit || !source) return word ? [word] : [];
    var words = wordsForUnit(source, unit);
    if (word && !words.some(function (item) { return item._key === word._key; })) {
      return [word];
    }
    return words;
  }

  // An explicit selection owns the player until the list it selected is seated.
  function bumpSelection() {
    state.selectionEpoch += 1;
  }

  function syncPlayerForCard(word) {
    if (!player) return;
    var words = queueWordsForCard(word);
    state.queueKeys = new Set(words.map(function (item) { return item._key; }));
    state.playerEpoch = state.selectionEpoch;
    player.setWords(words, word ? word._key : null);
  }

  // The queue is the single clock while it plays: the card follows the word whose
  // audio is starting, so the image and the sound never drift apart. Following only
  // repaints the card — the queue itself is left alone.
  var followPendingKey = null;

  function markSelectedInList(word) {
    var list = $("word-list");
    if (!list) return;
    var match = null;
    Array.prototype.forEach.call(list.children, function (item) {
      var current = Boolean(word) && item.getAttribute("data-word-key") === word._key;
      item.setAttribute("aria-current", current ? "true" : "false");
      if (current) match = item;
    });
    // Keep the playing word at the top of the list: the list scrolls with playback
    // instead of letting the current row drift out of view.
    if (match) {
      var listRect = list.getBoundingClientRect();
      var itemRect = match.getBoundingClientRect();
      list.scrollTop += itemRect.top - listRect.top;
    }
  }

  function followPlayerWord(snapshot) {
    if (!snapshot) return;
    var favorites = state.view === "favorites";
    if (state.view !== "learn" && !favorites) return;
    // Only an actually playing clip may move the card. A stopped or paused snapshot is
    // a leftover of the list that was just replaced.
    if (
      snapshot.status !== "playing" &&
      snapshot.status !== "loading" &&
      snapshot.status !== "preview"
    ) {
      followPendingKey = null;
      return;
    }
    // A selection made after this queue was seated wins until the new list takes over.
    if (state.playerEpoch !== state.selectionEpoch) return;
    var key = snapshot.wordKey || (snapshot.word && snapshot.word._key);
    if (!key) return;
    if (!state.queueKeys.has(key)) return;
    var active = state.activeCard && state.activeCard.word;
    if (active && active._key === key) {
      followPendingKey = null;
      return;
    }
    if (followPendingKey === key) return;
    var word = state.byKey.get(key);
    if (!word) return;
    followPendingKey = key;
    function done() {
      if (followPendingKey === key) followPendingKey = null;
    }
    if (favorites) {
      state.favoritesKey = key;
      markSelectedInFavoritesList(word);
      renderFavoriteCard(word, { syncQueue: false, noAuto: true }).then(done, done);
      return;
    }
    state.selectedWord = word;
    markSelectedInList(word);
    renderLearnCard(word, { syncQueue: false, noAuto: true }).then(done, done);
  }

  function initPlayer() {
    if (player) return;
    player = VocabAudioQueue.create({
      audio: $("audio-player"),
      media: VocabMedia,
      resolvePath: audioPath,
      onUpdate: updatePlayerUI,
      onError: function (message) { toast(message); },
    });
  }

  function updatePlayerUI(snapshot) {
    var bar = $("player-bar");
    if (!bar || !snapshot) return;
    var visible = snapshot.total > 0 &&
      (state.view === "learn" || state.view === "review" || state.view === "favorites");
    bar.hidden = !visible;
    if (!visible) return;

    var playerWord = snapshot.word ? snapshot.word.word : "";
    if (state.cardSettings.word_visibility === "hide") playerWord = VocabCardSettings.MASK;
    setText($("player-word"), playerWord);
    setText($("player-type"), snapshot.type === "example" ? "Example" : "Word");
    setText($("player-position"), snapshot.position);
    setText(
      $("player-time"),
      formatClock(snapshot.currentTime) + " / " + formatClock(snapshot.duration)
    );

    var toggle = $("player-toggle");
    var busy = snapshot.status === "playing" || snapshot.status === "loading";
    toggle.textContent = busy ? "⏸" : "▶";
    toggle.setAttribute("aria-label", busy ? "Pause" : "Play");
    toggle.title = busy ? "Pause" : "Play";
    $("player-prev").disabled = !snapshot.canPrev;
    $("player-next").disabled = !snapshot.canNext;
    $("player-stop").disabled = snapshot.status === "idle" || snapshot.status === "stopped";

    var seek = $("player-seek");
    var max = snapshot.duration > 0 ? snapshot.duration : 0;
    seek.max = String(max);
    seek.value = String(Math.min(snapshot.currentTime, max));
    seek.disabled = max <= 0;

    followPlayerWord(snapshot);
  }

  function applyPlaybackSpeed(rate) {
    var value = Number(rate);
    if (!Number.isFinite(value) || value <= 0) value = 1;
    // A saved speed from an older option list may sit between the current steps; snap it
    // to the nearest one so the select and the audio always agree.
    var nearest = PLAYBACK_SPEEDS[0];
    PLAYBACK_SPEEDS.forEach(function (speed) {
      if (Math.abs(speed - value) < Math.abs(nearest - value)) nearest = speed;
    });
    state.playbackRate = nearest;
    if (player) player.setRate(nearest);
    var select = $("player-speed");
    if (select) select.value = String(nearest);
  }

  function unlockAudio() {
    if (state.audioUnlocked) return;
    state.audioUnlocked = true;
    if (state.autoAudio && state.activeCard) maybeAutoPlay(state.activeCard.word);
  }

  function maybeAutoPlay(word) {
    if (!state.autoAudio || !state.audioUnlocked || !word || !player) return;
    if (state.view !== "learn" && state.view !== "review") return;
    if (state.lastAutoKey === word._key) return;
    state.lastAutoKey = word._key;
    player.previewCurrentWord();
  }

  // ── review ────────────────────────────────────────────────────────────────

  async function startReview() {
    var button = $("start-review");
    button.disabled = true;
    if (player) player.clear();
    try {
      var now = Date.now();
      var words = [];
      state.dueByKey = new Map();
      for (var index = 0; index < state.sources.length; index += 1) {
        var source = state.sources[index];
        var rows = await VocabStore.queryDue(source.dataset_id, now);
        rows.forEach(function (row) {
          var value = row.value || {};
          if (!source.keys.has(value.word_id)) return;
          var word = state.byKey.get(VocabStore.keyFor(source.dataset_id, value.word_id));
          if (!word) return;
          state.dueByKey.set(word._key, value);
          words.push(word);
        });
      }
      words.sort(function (a, b) {
        var left = (state.dueByKey.get(a._key) || {}).due_at || "";
        var right = (state.dueByKey.get(b._key) || {}).due_at || "";
        return String(left).localeCompare(String(right));
      });
      state.sessionTotal = words.length;
      state.session = VocabSession.create(words.map(function (word) { return word._key; }));
      if (!words.length) {
        renderReviewEmpty("Nothing is due right now.", "Study a unit in Learn, or come back when a review is scheduled.");
        setText($("review-progress"), "0 due");
        return;
      }
      setText($("review-progress"), words.length + " due");
      renderReviewCard();
    } catch (err) {
      renderReviewEmpty("Could not read the review queue.", err.message || String(err));
    } finally {
      button.disabled = false;
    }
  }

  function renderReviewEmpty(title, detail) {
    var box = $("review-card");
    clear(box);
    box.appendChild(emptyState(title, detail));
  }

  function renderReviewCard(options) {
    var opts = options || {};
    var box = $("review-card");
    var key = VocabSession.current(state.session);
    if (!key) {
      renderReviewDone();
      return;
    }
    var word = state.byKey.get(key);
    var progress = state.dueByKey.get(key) || null;
    var position = state.session.cursor + 1;
    setText($("review-progress"), position + " of " + state.session.queue.length + " · " +
      VocabSession.remaining(state.session) + " left");
    var card = createCard(word, progress, {
      mode: "review",
      flipped: Boolean(opts.flipped),
      onGrade: function (gradeKey, api) { return gradeInReview(word, gradeKey, api); },
      onMarksChanged: updateFavoriteBadge,
    });
    clear(box);
    box.appendChild(card.root);
    state.activeCard = card;
    if (opts.flipped) card.setFlipped(true);
    syncPlayerForCard(word);
    if (!opts.noAuto && state.audioUnlocked) maybeAutoPlay(word);
  }

  async function gradeInReview(word, gradeKey, api) {
    var session = state.session;
    var key = word._key;
    var previous = state.dueByKey.get(key) || null;
    var now = Date.now();
    var applied = VocabSession.applyGrade(session, key, previous, gradeKey, now);
    if (!applied.applied) {
      api.setBusy(false);
      toast("This card was already graded in this pass.");
      return;
    }
    try {
      var result = await VocabStore.gradeWord(sourceOf(word), word, gradeKey, now);
      forgetUnitProgress(word._unit_id);
      if (api.wasDue) state.dueCount = Math.max(0, state.dueCount - 1);
      updateDueBadge();
      VocabSession.advance(session);
      renderReviewCard();
      toast("Next review " + relativeDue(result.next.due_at, Date.now()));
    } catch (err) {
      session.graded.delete(key);
      api.setBusy(false);
      toast("Could not save: " + (err.message || err));
    }
  }

  function renderReviewDone() {
    var box = $("review-card");
    clear(box);
    if (player) player.clear();
    var reviewed = state.session ? state.session.graded.size : 0;
    setText($("review-progress"), "Pass complete · " + reviewed + " graded");
    box.appendChild(emptyState(
      "Pass complete.",
      "You graded " + reviewed + " word" + (reviewed === 1 ? "" : "s") + ". New due cards will appear here when their interval ends."
    ));
    state.session = null;
    state.activeCard = null;
  }

  // ── progress ──────────────────────────────────────────────────────────────

  function renderStats(latest) {
    var totals = { words: 0, learned: 0, due: 0, mastered: 0, reviews: 0 };
    state.sources.forEach(function (source) {
      var value = state.summaries.get(source.dataset_id) || {};
      totals.words += source.word_count;
      totals.learned += Number(value.learned_count) || 0;
      totals.due += Number(value.due_count) || 0;
      totals.mastered += Number(value.mastered_count) || 0;
      totals.reviews += Number(value.total_reviews) || 0;
    });
    var container = $("stats");
    clear(container);
    [
      ["Words learned", totals.learned + " / " + totals.words, percent(totals.learned, totals.words)],
      ["Due now", String(totals.due), totals.due ? "across all mounted books" : "nothing due"],
      ["Mastered", String(totals.mastered), "interval ≥ " + VocabScheduler.MASTERED_DAYS + " days"],
      ["Total reviews", String(totals.reviews), "graded cards"],
      ["Mastery", percent(totals.mastered, totals.words), "of everything mounted"],
    ].forEach(function (tile) {
      container.appendChild(h("div", { class: "stat" }, [
        h("span", { class: "k", text: tile[0] }),
        h("span", { class: "v", text: tile[1] }),
        h("span", { class: "h", text: tile[2] }),
      ]));
    });

    var bookList = $("book-stats");
    clear(bookList);
    state.sources.forEach(function (source) {
      var value = state.summaries.get(source.dataset_id) || {};
      var learned = Number(value.learned_count) || 0;
      var mastered = Number(value.mastered_count) || 0;
      var due = Number(value.due_count) || 0;
      var bar = h("div", { class: "bar" });
      bar.appendChild(h("i", { style: "width:" + percent(learned, source.word_count) }));
      bookList.appendChild(h("div", { class: "book-stat" }, [
        h("div", { class: "book-stat-head" }, [
          h("strong", { text: source.title }),
          h("span", { class: "muted", text: learned + " / " + source.word_count + " learned" }),
        ]),
        bar,
        h("div", { class: "book-stat-meta" }, [
          h("span", { text: due + " due" }),
          h("span", { text: mastered + " mastered" }),
          h("span", { text: (Number(value.total_reviews) || 0) + " reviews" }),
          h("span", { text: "v" + String(source.dataset_version).slice(0, 8) }),
        ]),
      ]));
    });
    setText($("progress-note"),
      "Updated " + localTime(latest) + " · algorithm " + VocabScheduler.ALGORITHM_VERSION);
  }

  function percent(part, whole) {
    if (!whole) return "0%";
    return Math.round((part / whole) * 1000) / 10 + "%";
  }

  // ── practice ──────────────────────────────────────────────────────────────

  function practiceWord() {
    if (state.selectedWord) return state.selectedWord;
    if (state.session) {
      var key = VocabSession.current(state.session);
      if (key && state.byKey.has(key)) return state.byKey.get(key);
    }
    var unit = state.unitId ? state.unitsById.get(state.unitId) : null;
    if (!unit) return null;
    var source = state.bySource.get(unit.dataset_id);
    var words = wordsForUnit(source, unit);
    return words[0] || null;
  }

  function renderPractice() {
    var word = practiceWord();
    var target = $("practice-target");
    clear(target);
    if (!word) {
      target.appendChild(h("p", { class: "muted", text: "Choose a word in Learn first." }));
      return;
    }
    target.appendChild(h("span", { class: "muted small", text: word._dataset_title + " · " + word.unit_label }));
    target.appendChild(h("span", { class: "w", text: word.word }));
    target.appendChild(h("span", { class: "ipa", text: formatIpa(word.ipa) }));
    target.appendChild(h("span", { class: "muted small", text: word.meaning }));

    var buttons = $("mode-buttons");
    clear(buttons);
    VocabPractice.MODES.forEach(function (mode) {
      buttons.appendChild(h("button", {
        type: "button",
        class: state.practiceMode === mode.id ? "is-active" : "",
        text: mode.label,
        onclick: function () {
          state.practiceMode = mode.id;
          renderPractice();
        },
      }));
    });
    updatePreview();
  }

  function currentPracticeProgress() {
    if (state.activeCard && state.activeCard.api) return state.activeCard.api.progress || null;
    return null;
  }

  function updatePreview() {
    var word = practiceWord();
    if (!word) return;
    var question = $("practice-question").value.trim();
    var prompt = VocabPractice.buildPrompt(word, state.practiceMode, question);
    var context = VocabPractice.buildContext(word, state.practiceMode, question, currentPracticeProgress());
    setText($("context-preview"), prompt + "\n\n— context —\n" + JSON.stringify(context, null, 2));
  }

  async function sendContext() {
    var word = practiceWord();
    if (!word) { toast("Choose a word first."); return; }
    var question = $("practice-question").value.trim();
    var context = VocabPractice.buildContext(word, state.practiceMode, question, currentPracticeProgress());
    var status = $("practice-status");
    status.className = "status";
    setText(status, "Sending…");
    try {
      await delveta.agent.setContext(context);
      status.className = "status ok";
      setText(status, "Context queued. Send your message in the open chat; the Agent will see this card on its next turn.");
    } catch (err) {
      status.className = "status err";
      if (err && err.code === "NO_SESSION") {
        setText(status, "Open a chat window first, then send again.");
      } else if (err && err.code === "CONTEXT_TOO_LARGE") {
        setText(status, "The context is too large for the host limit.");
      } else {
        setText(status, "Could not queue the context: " + (err && err.message ? err.message : err));
      }
    }
  }

  function copyPrompt() {
    var word = practiceWord();
    if (!word) return;
    var text = VocabPractice.buildPrompt(word, state.practiceMode, $("practice-question").value.trim());
    var status = $("practice-status");
    function done(ok) {
      status.className = "status" + (ok ? " ok" : " err");
      setText(status, ok ? "Prompt copied. Paste it into the chat." : "Copy was blocked; select the preview text instead.");
    }
    copyText(text, done);
  }

  function fallbackCopy(text, done) {
    var area = h("textarea", { style: "position:fixed;left:-9999px;top:0;" });
    area.value = text;
    document.body.appendChild(area);
    area.select();
    var ok = false;
    try { ok = document.execCommand("copy"); } catch (err) { ok = false; }
    document.body.removeChild(area);
    done(ok);
  }

  // ── data packs ────────────────────────────────────────────────────────────

  function packStatus(text, kind) {
    var node = $("pack-status");
    node.className = "status" + (kind ? " " + kind : "");
    setText(node, text || "");
  }

  // There is no byte-level progress in this runtime: the renderer's upload listeners
  // never fire, and the host cannot see the server's validation stage. An indeterminate
  // bar plus an honest sentence is the whole truth the client owns.
  var IMPORT_WAIT_TEXT =
    "Uploading and processing the data pack, please wait. Large packs can take a while — " +
    "keep this page open.";

  function packBusy(text) {
    $("pack-progress-wrap").hidden = false;
    var bar = $("pack-progress");
    if (bar) bar.removeAttribute("value");
    setText($("pack-progress-text"), text || IMPORT_WAIT_TEXT);
  }

  function hidePackProgress() {
    $("pack-progress-wrap").hidden = true;
    var bar = $("pack-progress");
    if (bar) bar.removeAttribute("value");
    setText($("pack-progress-text"), "");
  }

  function packSnapshot() {
    var map = new Map();
    (state.packList || []).forEach(function (pack) {
      map.set(pack.dataset_id, pack.pack_id);
    });
    return map;
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  // A new dataset, or a new pack id for an existing dataset, is the server's own
  // evidence that the import committed.
  function importedSince(before, packs) {
    return (packs || []).some(function (pack) {
      return before.get(pack.dataset_id) !== pack.pack_id;
    });
  }

  async function waitForImportOutcome(before, attempts) {
    for (var i = 0; i < attempts; i++) {
      try {
        var listed = await delveta.datapacks.list();
        var packs = (listed && listed.datapacks) || [];
        state.packList = packs;
        if (importedSince(before, packs)) return "imported";
      } catch (_) { /* the list itself may be interrupted; keep waiting */ }
      if (i < attempts - 1) await sleep(2000);
    }
    return "unknown";
  }

  async function confirmImport(before) {
    var outcome = await waitForImportOutcome(before, 6);
    if (outcome === "imported") {
      packStatus("Imported. The server confirms the Data Pack is mounted.", "ok");
      hidePackProgress();
      $("pack-recheck").hidden = true;
      state.importBefore = null;
      await reloadMountedData();
      await refreshPacksView();
      return;
    }
    packStatus(
      "Import result pending confirmation. The server may still be processing this pack; " +
      "check again in a moment.", "warn"
    );
    packBusy("Waiting for the server to report the final state.");
    $("pack-recheck").hidden = false;
  }

  // Two refreshes can overlap (the mount reload and an explicit refresh after an
  // import both request the list). Only the newest result may paint, and it clears
  // the container immediately before appending so no stale rows survive.
  var packsViewSeq = 0;

  async function refreshPacksView(options) {
    var opts = options || {};
    var listBox = $("pack-list");
    if (!listBox) return;
    var seq = ++packsViewSeq;
    if (!window.delveta || !delveta.datapacks) {
      clear(listBox);
      listBox.appendChild(h("p", { class: "muted", text: "This host does not expose the Data Pack API." }));
      setText($("pack-count"), "0");
      return;
    }
    // Startup already listed the packs to mount them; re-listing would be another
    // round trip before the first paint.
    if (!opts.skipList) {
      try {
        var listed = await delveta.datapacks.list();
        if (seq !== packsViewSeq) return;
        state.packList = (listed && listed.datapacks) || [];
      } catch (err) {
        if (seq !== packsViewSeq) return;
        clear(listBox);
        listBox.appendChild(h("p", { class: "status err", text: "Could not list Data Packs: " + (err.message || err) }));
        setText($("pack-count"), "0");
        return;
      }
    }
    clear(listBox);
    setText($("pack-count"), String(state.packList.length));

    var demo = state.bySource.get(DEMO_ID);
    listBox.appendChild(h("div", { class: "pack-row is-demo" }, [
      h("div", { class: "pack-main" }, [
        h("strong", { text: "Demo" }),
        h("span", { class: "muted", text: (demo ? demo.word_count : 0) + " words · built into the extension" }),
      ]),
    ]));

    state.localPacks.forEach(function (pack) {
      var error = state.localErrors.get(pack.dataset_id);
      var source = state.bySource.get(pack.dataset_id);
      var detail = [
        pack.dataset_id,
        (pack.record_count || 0) + " words",
        "schema v" + (pack.schema_version || 1),
        "v" + pack.version,
        "read from this computer",
      ].join(" · ");
      listBox.appendChild(h("div", { class: "pack-row is-local" }, [
        h("div", { class: "pack-main" }, [
          h("strong", { text: pack.title || pack.dataset_id }),
          h("span", { class: "muted", text: detail }),
          source ? null : h("span", { class: "muted small", text: "Not mounted" + (error ? ": " + error : "") }),
        ]),
        h("button", {
          type: "button",
          class: "ghost",
          text: "Folder…",
          title: "Open the local data settings",
          onclick: function () { setSettingsOpen(true); },
        }),
      ]));
    });

    state.packList.forEach(function (pack) {
      var source = state.bySource.get(pack.dataset_id);
      var error = state.packErrors.get(pack.dataset_id);
      var detail = [
        pack.dataset_id,
        (pack.record_count || 0) + " words",
        formatBytes(pack.size_bytes),
        "schema v" + pack.schema_version,
        "v" + pack.version,
      ].join(" · ");
      var action = h("button", {
        type: "button",
        class: "ghost danger",
        text: "Delete",
        onclick: function () { deletePack(pack); },
      });
      listBox.appendChild(h("div", { class: "pack-row" }, [
        h("div", { class: "pack-main" }, [
          h("strong", { text: pack.title || pack.dataset_id }),
          h("span", { class: "muted", text: detail }),
          h("span", { class: "muted small", text: "imported " + localTime(pack.imported_at) }),
          error ? h("span", { class: "status err", text: "Not mounted: " + error }) : null,
        ]),
        action,
      ]));
    });
    if (!state.packList.length) {
      listBox.appendChild(h("p", { class: "muted small", text: "No Book Data Packs imported yet. The demo still works on its own." }));
    }
  }

  async function importPack(file) {
    if (!file) return;
    if (!/\.zip$/i.test(file.name)) {
      packStatus("Choose the Book .zip file produced by the extension's packaging script.", "err");
      return;
    }
    // Snapshot the server's pack list first: if the response is lost, this snapshot is
    // the only way to tell what the import actually did.
    try {
      var listed = await delveta.datapacks.list();
      state.packList = (listed && listed.datapacks) || [];
    } catch (_) { /* an unreadable list is repaired by the refresh after the import */ }
    var before = packSnapshot();
    state.importBefore = before;

    packStatus("", "");
    packBusy(IMPORT_WAIT_TEXT);
    $("pack-recheck").hidden = true;
    $("pack-import").disabled = true;
    try {
      var result = await delveta.datapacks.import(file, {});
      packStatus("Ready.", "ok");
      if (result && result.duplicate) {
        toast("This exact archive was already imported.");
      } else if (result && result.replaced) {
        toast("Replaced the existing " + (result.title || result.dataset_id) + " pack.");
      } else {
        toast("Imported " + (result && (result.title || result.dataset_id) || "the Book") + ".");
      }
      hidePackProgress();
      state.importBefore = null;
      await reloadMountedData();
      await refreshPacksView();
    } catch (err) {
      var message = err && err.message ? err.message : String(err);
      // A status means the server answered. Older hosts omitted it on the bridge, so
      // an `HTTP_<code>` error code is the same evidence.
      var fromServer = (typeof err.status === "number" && err.status > 0)
        || /^HTTP_\d+$/.test(String((err && err.code) || ""));
      if (fromServer) {
        // The server answered; its verdict is final.
        packStatus("Import failed: " + message, "err");
        hidePackProgress();
        state.importBefore = null;
        await refreshPacksView();
      } else {
        // No server verdict (network drop, timeout, closed connection). The client
        // cannot cancel server work, so it must never claim the import was cancelled
        // or discarded; ask the server what it actually has.
        packStatus("Connection interrupted. Checking the server for the import result…", "");
        packBusy("Checking the server for the final state.");
        await confirmImport(before);
      }
    } finally {
      $("pack-import").disabled = false;
    }
  }

  async function recheckImport() {
    var before = state.importBefore || new Map();
    $("pack-recheck").disabled = true;
    packStatus("Checking the server for the import result…", "");
    try {
      await confirmImport(before);
    } finally {
      $("pack-recheck").disabled = false;
    }
  }

  async function deletePack(pack) {
    var title = pack.title || pack.dataset_id;
    var ok = window.confirm(
      "Delete “" + title + "”?\n\nIts data and media are removed from this account. " +
      "Progress and review history are kept and relink if you import the same dataset again."
    );
    if (!ok) return;
    packStatus("Deleting " + title + "…", "");
    try {
      await delveta.datapacks.remove(pack.pack_id);
      toast(title + " removed. Progress was kept.");
      packStatus("Deleted.", "ok");
      await reloadMountedData();
      await refreshPacksView();
    } catch (err) {
      packStatus("Could not delete: " + (err.message || err), "err");
    }
  }

  // ── views ─────────────────────────────────────────────────────────────────

  function setView(name) {
    var previousView = state.view;
    state.view = name;
    if (player && previousView !== name) {
      player.stop();
      if (name === "review" && !state.session) player.clear();
    }
    document.querySelectorAll(".tab").forEach(function (tab) {
      var active = tab.dataset.view === name;
      tab.classList.toggle("is-active", active);
      tab.setAttribute("aria-selected", active ? "true" : "false");
    });
    document.querySelectorAll(".view").forEach(function (view) {
      var active = view.id === "view-" + name;
      view.classList.toggle("is-active", active);
      view.hidden = !active;
    });
    if (name === "review") {
      refreshDue().then(function (count) {
        if (!state.session && !$("review-card").firstChild) {
          renderReviewEmpty(count + " word" + (count === 1 ? "" : "s") + " due.",
            "Start a pass to grade them. Grades are saved in your account.");
        }
      });
    } else if (name === "progress") {
      loadProgress(false);
    } else if (name === "practice") {
      renderPractice();
    } else if (name === "favorites") {
      renderFavorites();
    } else if (name === "learn") {
      renderUnit();
    } else if (name === "packs") {
      refreshPacksView();
    }
  }

  function emptyState(title, detail) {
    return h("div", { class: "empty" }, [
      h("h3", { text: title }),
      detail ? h("p", { class: "muted", text: detail }) : null,
    ]);
  }

  function renderFatal(title, err) {
    clear($("learn-stage"));
    $("learn-stage").appendChild(emptyState(title, err && err.message ? err.message : String(err)));
  }

  // ── wiring ────────────────────────────────────────────────────────────────

  function wire() {
    document.querySelectorAll(".tab").forEach(function (tab) {
      tab.addEventListener("click", function () {
        setSettingsOpen(false);
        setView(tab.dataset.view);
      });
    });
    $("settings-toggle").addEventListener("click", function () {
      setSettingsOpen(!settingsOpen());
    });
    document.addEventListener("pointerdown", function (event) {
      if (!settingsOpen()) return;
      var panel = $("settings-panel");
      if (panel.contains(event.target)) return;
      if ($("settings-toggle").contains(event.target)) return;
      setSettingsOpen(false);
    });
    document.addEventListener("keydown", function (event) {
      if (event.key !== "Escape" || !settingsOpen()) return;
      setSettingsOpen(false);
      $("settings-toggle").focus();
    });
    window.addEventListener("resize", function () {
      if (settingsOpen()) placeSettingsPanel();
    });
    $("book-select").addEventListener("change", function () {
      selectSource($("book-select").value);
    });
    $("unit-select").addEventListener("change", function () {
      selectUnit($("unit-select").value);
    });
    $("word-visibility").addEventListener("change", function (event) {
      changeCardSetting("word_visibility", event.target.value);
    });
    $("example-visibility").addEventListener("change", function (event) {
      changeCardSetting("example_visibility", event.target.value);
    });
    $("chinese-visibility").addEventListener("change", function (event) {
      changeCardSetting("chinese_visibility", event.target.value);
    });
    $("player-image").addEventListener("change", function (event) {
      changeCardSetting("image_visibility", event.target.value === "show" ? "show" : "hide");
    });
    $("start-review").addEventListener("click", function () {
      state.session = null;
      state.activeCard = null;
      clear($("review-card"));
      startReview();
    });
    $("refresh-stats").addEventListener("click", function () { loadProgress(true); });
    $("send-context").addEventListener("click", sendContext);
    $("copy-prompt").addEventListener("click", copyPrompt);
    $("practice-question").addEventListener("input", updatePreview);
    $("player-prev").addEventListener("click", function () { if (player) player.previous(); });
    $("player-toggle").addEventListener("click", function () { if (player) player.toggle(); });
    $("player-next").addEventListener("click", function () { if (player) player.next(); });
    $("player-stop").addEventListener("click", function () { if (player) player.stop(); });
    $("player-speed").addEventListener("change", function (event) {
      applyPlaybackSpeed(event.target.value);
      writePref("vocab4k:speed", String(state.playbackRate));
    });
    $("player-seek").addEventListener("input", function (event) {
      if (player) player.seek(Number(event.target.value));
    });
    $("auto-audio").addEventListener("change", function (event) {
      state.autoAudio = event.target.checked;
      writePref("vocab4k:auto", state.autoAudio ? "1" : "0");
      if (state.autoAudio) {
        maybeAutoPlay(state.activeCard && state.activeCard.word);
      } else if (player && player.snapshot().previewing) {
        player.pause();
      }
    });
    $("pack-import").addEventListener("click", function () { $("pack-file").click(); });
    $("pack-file").addEventListener("change", function (event) {
      var file = event.target.files && event.target.files[0];
      event.target.value = "";
      importPack(file);
    });
    $("pack-recheck").addEventListener("click", recheckImport);
    $("local-data-choose").addEventListener("click", chooseLocalFolder);
    $("local-data-forget").addEventListener("click", forgetLocalFolder);

    document.querySelectorAll(".fav-mode-button").forEach(function (button) {
      button.addEventListener("click", function () {
        state.favoritesGroup = button.dataset.favGroup === "tags" ? "tags" : "stars";
        document.querySelectorAll(".fav-mode-button").forEach(function (other) {
          var active = other.dataset.favGroup === state.favoritesGroup;
          other.classList.toggle("is-active", active);
          other.setAttribute("aria-pressed", active ? "true" : "false");
        });
        renderFavorites();
      });
    });
    $("favorites-sort").addEventListener("change", function (event) {
      state.favoritesSort = event.target.value;
      renderFavorites();
    });
    $("favorites-stars").addEventListener("change", function (event) {
      state.favoritesStar = Math.max(0, Math.min(5, Number(event.target.value) || 0));
      renderFavorites();
    });
    $("favorites-tag").addEventListener("change", function (event) {
      state.favoritesTag = event.target.value || "";
      renderFavorites();
    });
    $("favorites-play").addEventListener("click", playFavorites);

    $("tag-new-add").addEventListener("click", addTagFromInput);
    $("tag-new-input").addEventListener("keydown", function (event) {
      if (event.key === "Enter") {
        event.preventDefault();
        addTagFromInput();
      }
    });
    $("tag-save").addEventListener("click", saveTagDialog);
    $("tag-cancel").addEventListener("click", function () { closeTagDialog(false); });
    $("tag-dialog").addEventListener("close", function () {
      // Escape closes the native dialog without going through the buttons.
      if (tagDialog.resolve) closeTagDialog(false);
    });

    var debounce = null;
    $("search-input").addEventListener("input", function (event) {
      clearTimeout(debounce);
      var value = event.target.value.trim();
      debounce = setTimeout(function () {
        state.search = value;
        $("search-clear").hidden = !value;
        if (state.view !== "learn") setView("learn");
        if (value) {
          var matches = searchMatches();
          if (
            !state.selectedWord ||
            !matches.some(function (word) { return word._key === state.selectedWord._key; })
          ) {
            state.selectedWord = matches[0] || null;
          }
        }
        bumpSelection();
        syncPlayerForCard(state.selectedWord);
        renderUnit();
      }, 140);
    });
    $("search-clear").addEventListener("click", function () {
      state.search = "";
      $("search-input").value = "";
      $("search-clear").hidden = true;
      bumpSelection();
      syncPlayerForCard(state.selectedWord || null);
      renderUnit();
    });

    document.addEventListener("pointerdown", unlockAudio, { once: true });
    window.addEventListener("pagehide", function () {
      if (player) player.stop();
    });
    document.addEventListener("keydown", function (event) {
      var tag = event.target && event.target.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      // A native dialog owns its own Escape/Enter/Space handling; card shortcuts must
      // not fire behind it.
      if (event.target && event.target.closest && event.target.closest("dialog")) return;
      if (event.key === "Escape" && state.view === "review") { setView("learn"); return; }
      if (event.key === " ") {
        if (!state.activeCard) return;
        event.preventDefault();
        state.activeCard.setFlipped(!state.activeCard.root.classList.contains("is-flipped"));
      }
      var map = { "1": "again", "2": "hard", "3": "good", "4": "easy" };
      if (map[event.key] && state.activeCard && state.activeCard.root.classList.contains("is-flipped")) {
        event.preventDefault();
        var button = state.activeCard.gradeButtons[map[event.key]];
        if (button && !button.disabled) button.click();
      }
    });
  }

  async function init() {
    state.ready = true;
    setMeta("Loading the course…");
    try {
      await loadDemo();
      await loadLocalData();
      await loadPacks();
    } catch (err) {
      return;
    }
    buildSelectors();
    // Card settings and marks are independent reads: one round trip each, in parallel.
    await Promise.all([loadCardSettings(), loadMarks()]);
    var savedUnit = readPref("vocab4k:unit", "");
    var savedSource = readPref("vocab4k:source", "");
    // The summary only feeds the progress/stats surfaces, so it runs alongside the first
    // unit's card render instead of delaying it.
    var summary = loadSummary();
    if (savedUnit && state.unitsById.has(savedUnit)) {
      selectUnit(savedUnit, { silent: true });
    } else {
      var source = state.bySource.get(savedSource) || state.sources[0];
      var first = source && source.units[0];
      if (first) selectUnit(first._id, { silent: true });
    }
    await summary;
    await refreshPacksView({ skipList: true });
    updateMeta();
  }

  function boot() {
    initPlayer();
    wire();
    applySavedPreferences();
    if (!window.delveta) {
      setMeta("Open this extension from the app.");
      renderFatal("The host bridge is not available.", "Open the extension inside Delveta.");
      return;
    }
    delveta.onReady(function () { init(); });
    setTimeout(function () {
      if (!state.ready) {
        setMeta("Waiting for the host…");
        renderFatal("Waiting for the host.", "Open the extension from Tools → More → Tools.");
      }
    }, 4000);
  }

  boot();
})();
