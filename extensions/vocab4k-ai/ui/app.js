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
    autoAudio: true,
    audioUnlocked: false,
    lastAutoKey: null,
    activeCard: null,
    summaries: new Map(),
    packErrors: new Map(),
    packList: [],
    importBefore: null,
  };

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

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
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
    for (var index = 0; index < packs.length; index += 1) {
      var pack = packs[index];
      var base = "packs/" + pack.pack_id + "/";
      var dataFile = pack.data_file || "data/words.json";
      try {
        var dataset = await VocabMedia.loadDataset(base + dataFile);
        addSource(dataset, {
          dataset_id: pack.dataset_id,
          title: pack.title || pack.dataset_id,
          pack_id: pack.pack_id,
          imported_at: pack.imported_at,
          media_base: base,
          record_count: pack.record_count,
        });
      } catch (err) {
        state.packErrors.set(
          pack.dataset_id,
          err && err.message ? err.message : String(err)
        );
      }
    }
    return packs;
  }

  async function resetSources() {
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
    refreshPacksView();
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
        text: "Unit " + unit.unit + " (" + unit.word_count + ")",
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
    var words = source.wordsByUnit.get(unit.id) || [];
    var keep = state.selectedWord && words.some(function (word) {
      return word._key === state.selectedWord._key;
    });
    if (!keep) state.selectedWord = words[0] || null;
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
    var totalDue = 0;
    var latest = null;
    var failure = null;
    for (var index = 0; index < state.sources.length; index += 1) {
      var source = state.sources[index];
      try {
        var row = force
          ? await VocabStore.rebuildSummary(source, now)
          : await VocabStore.ensureSummary(source, now);
        row = await VocabStore.refreshDueCount(source, now);
        var value = (row && row.value) || {};
        state.summaries.set(source.dataset_id, value);
        totalDue += Number(value.due_count) || 0;
        if (!latest || String(value.last_updated || "") > latest) {
          latest = String(value.last_updated || "");
        }
      } catch (err) {
        failure = err;
      }
    }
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
    var words = source.wordsByUnit.get(unit.id) || [];
    var map = new Map();
    try {
      var ids = words.map(function (word) { return word.word_id; });
      if (ids.length) {
        var page = await delveta.storage.query("progress", {
          filter: {
            and: [
              { field: "dataset_id", op: "eq", value: source.dataset_id },
              { field: "word_id", op: "in", value: ids },
            ],
          },
          limit: 200,
        });
        (page.items || []).forEach(function (row) {
          if (row.value && row.value.word_id) map.set(row.value.word_id, row.value);
        });
      }
    } catch (err) {
      console.warn("unit progress read failed", err);
    }
    state.unitProgress.set(unit._id, map);
    return map;
  }

  function forgetUnitProgress(unitId) {
    state.unitProgress.delete(unitId);
  }

  // ── learn view ────────────────────────────────────────────────────────────

  async function renderUnit() {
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
      renderSearchResults();
      return;
    }
    var words = source.wordsByUnit.get(unit.id) || [];
    var progress = await unitProgressMap(source, unit);
    if (state.view !== "learn") return;
    renderWordList(words, progress);
    var selected = state.selectedWord;
    if (!selected || selected._unit_id !== unit._id) selected = words[0] || null;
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
      state.search = "";
      $("search-input").value = "";
      $("search-clear").hidden = true;
      $("book-select").value = word._dataset_id;
      populateUnits(source, word._unit_id);
      writePref("vocab4k:unit", word._unit_id);
      writePref("vocab4k:source", word._dataset_id);
    }
    await renderUnit();
    if (state.view === "practice") renderPractice();
  }

  function renderSearchResults() {
    var query = state.search.toLowerCase();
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
    setText($("list-caption"),
      matches.length + " match" + (matches.length === 1 ? "" : "es") +
      " across " + state.sources.length + " mounted dataset" + (state.sources.length === 1 ? "" : "s"));
    var list = $("word-list");
    clear(list);
    matches.slice(0, SEARCH_LIMIT).forEach(function (word) {
      list.appendChild(h("li", {
        role: "button",
        tabindex: "0",
        onclick: function () { selectWord(word, { syncSource: true }); },
        onkeydown: function (event) {
          if (event.key === "Enter" || event.key === " ") { event.preventDefault(); selectWord(word, { syncSource: true }); }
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

  async function renderLearnCard(word, options) {
    var opts = options || {};
    var source = sourceOf(word);
    var progress = null;
    try {
      var row = await VocabStore.getProgress(source.dataset_id, word.word_id);
      progress = row ? row.value : null;
    } catch (err) {
      console.warn("progress read failed", err);
    }
    if (state.selectedWord && state.selectedWord._key !== word._key) return;
    var card = createCard(word, progress, {
      mode: "learn",
      flipped: Boolean(opts.flipped),
      onGrade: function (gradeKey, api) { return gradeInLearn(word, gradeKey, api); },
    });
    var stage = $("learn-stage");
    clear(stage);
    stage.appendChild(card.root);
    state.activeCard = card;
    if (opts.flipped) card.setFlipped(true);
    if (!opts.noAuto) maybeAutoPlay(word);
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
    var card = h("article", { class: "card", "aria-label": word.word });
    var inner = h("div", { class: "card-inner" });
    var front = h("div", { class: "card-face card-front" });
    var back = h("div", { class: "card-face card-back" });

    // front -----------------------------------------------------------------
    var speak = h("button", {
      type: "button",
      class: "speak",
      title: "Play pronunciation",
      "aria-label": "Play pronunciation of " + word.word,
      onclick: function () { playWord(word); },
      text: "▶",
    });
    var imageWrap = h("div", { class: "image-wrap" });
    var img = h("img", { alt: word.word, loading: "eager" });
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
    front.appendChild(h("div", { class: "card-head" }, [
      h("span", { class: "unit-chip", text: word.unit_label }),
      h("span", { class: "unit-chip", text: source ? source.title : word._dataset_title }),
    ]));
    front.appendChild(h("div", { class: "word-row" }, [
      h("h2", { text: word.word }),
      speak,
    ]));
    front.appendChild(h("p", { class: "ipa", text: word.ipa || "" }));
    front.appendChild(imageWrap);
    front.appendChild(h("div", { class: "card-actions" }, [
      flipButton,
      h("button", {
        type: "button",
        class: "ghost",
        text: "Play example",
        onclick: function () { playExample(word); },
      }),
    ]));
    front.appendChild(h("p", { class: "muted small", text: "Space flips the card · 1–4 grades it." }));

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
    var exampleZh = h("p", { class: "zh", text: word.example_zh });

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
      h("h2", { text: word.word }),
      h("button", {
        type: "button",
        class: "speak",
        title: "Play pronunciation",
        "aria-label": "Play pronunciation of " + word.word,
        onclick: function () { playWord(word); },
        text: "▶",
      }),
    ]));
    back.appendChild(h("div", { class: "meaning-block" }, [
      h("span", { class: "label", text: "Meaning" }),
      meaningEn,
      meaningZh,
    ]));
    back.appendChild(h("div", { class: "example" }, [
      h("span", { class: "label", text: "Example" }),
      exampleEn,
      exampleZh,
      h("button", {
        type: "button",
        class: "link",
        text: "Play example audio",
        onclick: function () { playExample(word); },
      }),
    ]));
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

    function applyLang() {
      var showEn = state.lang !== "zh";
      var showZh = state.lang !== "en";
      meaningEn.hidden = !showEn;
      exampleEn.hidden = !showEn;
      meaningZh.hidden = !showZh;
      exampleZh.hidden = !showZh;
    }
    applyLang();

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

    return {
      root: card,
      setFlipped: card.setFlipped,
      gradeButtons: gradeButtons,
      statusLine: statusLine,
      setStatus: setStatus,
      api: api,
      word: word,
    };
  }

  function setLang(lang) {
    state.lang = lang;
    writePref("vocab4k:lang", lang);
    if (state.activeCard) {
      if (state.view === "review") renderReviewCard();
      else if (state.selectedWord) renderLearnCard(state.selectedWord, { flipped: true, noAuto: true });
    }
  }

  function applySavedPreferences() {
    var lang = readPref("vocab4k:lang", "both");
    if (lang === "en" || lang === "zh" || lang === "both") state.lang = lang;
    var auto = readPref("vocab4k:auto", "1");
    state.autoAudio = auto !== "0";
    $("auto-audio").checked = state.autoAudio;
  }

  // ── audio ─────────────────────────────────────────────────────────────────

  function unlockAudio() {
    if (state.audioUnlocked) return;
    state.audioUnlocked = true;
    if (state.autoAudio && state.activeCard && state.view === "learn") {
      maybeAutoPlay(state.activeCard.word);
    }
  }

  function maybeAutoPlay(word) {
    if (!state.autoAudio || !state.audioUnlocked || !word) return;
    if (state.lastAutoKey === word._key) return;
    state.lastAutoKey = word._key;
    VocabMedia.playAudio($("audio-word"), mediaPath(word, "audio_word"));
  }

  function playWord(word) {
    VocabMedia.playAudio($("audio-word"), mediaPath(word, "audio_word")).then(function (ok) {
      if (!ok) toast("Word audio could not be played.");
    });
  }

  function playExample(word) {
    VocabMedia.playAudio($("audio-example"), mediaPath(word, "audio_example")).then(function (ok) {
      if (!ok) toast("Example audio could not be played.");
    });
  }

  // ── review ────────────────────────────────────────────────────────────────

  async function startReview() {
    var button = $("start-review");
    button.disabled = true;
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

  function renderReviewCard() {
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
      onGrade: function (gradeKey, api) { return gradeInReview(word, gradeKey, api); },
    });
    clear(box);
    box.appendChild(card.root);
    state.activeCard = card;
    if (state.audioUnlocked) maybeAutoPlay(word);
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
    var words = source.wordsByUnit.get(unit.id) || [];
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
    target.appendChild(h("span", { class: "ipa", text: word.ipa || "" }));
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
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, function () { fallbackCopy(text, done); });
    } else {
      fallbackCopy(text, done);
    }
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

  async function refreshPacksView() {
    var listBox = $("pack-list");
    if (!listBox) return;
    var seq = ++packsViewSeq;
    if (!window.delveta || !delveta.datapacks) {
      clear(listBox);
      listBox.appendChild(h("p", { class: "muted", text: "This host does not expose the Data Pack API." }));
      setText($("pack-count"), "0");
      return;
    }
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
    clear(listBox);
    setText($("pack-count"), String(state.packList.length));

    var demo = state.bySource.get(DEMO_ID);
    listBox.appendChild(h("div", { class: "pack-row is-demo" }, [
      h("div", { class: "pack-main" }, [
        h("strong", { text: "Demo" }),
        h("span", { class: "muted", text: (demo ? demo.word_count : 0) + " words · built into the extension" }),
      ]),
    ]));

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
    state.view = name;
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
      tab.addEventListener("click", function () { setView(tab.dataset.view); });
    });
    $("book-select").addEventListener("change", function () {
      selectSource($("book-select").value);
    });
    $("unit-select").addEventListener("change", function () {
      selectUnit($("unit-select").value);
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
    $("auto-audio").addEventListener("change", function (event) {
      state.autoAudio = event.target.checked;
      writePref("vocab4k:auto", state.autoAudio ? "1" : "0");
      if (state.autoAudio) maybeAutoPlay(state.activeCard && state.activeCard.word);
    });
    $("pack-import").addEventListener("click", function () { $("pack-file").click(); });
    $("pack-file").addEventListener("change", function (event) {
      var file = event.target.files && event.target.files[0];
      event.target.value = "";
      importPack(file);
    });
    $("pack-recheck").addEventListener("click", recheckImport);

    var debounce = null;
    $("search-input").addEventListener("input", function (event) {
      clearTimeout(debounce);
      var value = event.target.value.trim();
      debounce = setTimeout(function () {
        state.search = value;
        $("search-clear").hidden = !value;
        if (state.view !== "learn") setView("learn");
        if (value) renderSearchResults();
        else renderUnit();
      }, 140);
    });
    $("search-clear").addEventListener("click", function () {
      state.search = "";
      $("search-input").value = "";
      $("search-clear").hidden = true;
      renderUnit();
    });

    document.addEventListener("pointerdown", unlockAudio, { once: true });
    document.addEventListener("keydown", function (event) {
      var tag = event.target && event.target.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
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
      await loadPacks();
    } catch (err) {
      return;
    }
    buildSelectors();
    var savedUnit = readPref("vocab4k:unit", "");
    var savedSource = readPref("vocab4k:source", "");
    if (savedUnit && state.unitsById.has(savedUnit)) {
      selectUnit(savedUnit, { silent: true });
    } else {
      var source = state.bySource.get(savedSource) || state.sources[0];
      var first = source && source.units[0];
      if (first) selectUnit(first._id, { silent: true });
    }
    await loadSummary();
    await refreshPacksView();
    updateMeta();
  }

  function boot() {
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
