/* AI Practice: vocabulary context for the host Agent.
 *
 * The extension cannot call a model. It can only queue a context block with
 * delveta.agent.setContext; the host fences that block as untrusted data for the next
 * chat turn. So this module builds two artefacts:
 *
 *   context  structured data describing the current word and the practice intent
 *   prompt   a ready-to-paste sentence the user can send in the open chat
 *
 * Neither artefact instructs the Agent to change tools, permissions or routing.
 */
(function (root) {
  "use strict";

  var MAX_BYTES = 8 * 1024;

  var MODES = [
    {
      id: "compare",
      label: "Compare words",
      task: "Explain how this word differs from a near-synonym the learner is likely to confuse it with. Give one example of each.",
      prompt: "Compare “{word}” with a similar word learners often confuse it with. Explain the difference and give one example sentence for each.",
    },
    {
      id: "synonyms",
      label: "Synonyms",
      task: "List common synonyms and antonyms, note register or collocation differences, and flag any that are not interchangeable.",
      prompt: "Give synonyms and antonyms for “{word}”. Note register and collocation differences, and say which ones are not interchangeable.",
    },
    {
      id: "sentence",
      label: "Make sentences",
      task: "Write three sentences that use the word in different contexts, from everyday to formal, then explain the grammar pattern in each.",
      prompt: "Write three sentences using “{word}” in different contexts (everyday to formal), then explain the grammar pattern in each.",
    },
    {
      id: "conversation",
      label: "Conversation",
      task: "Start a short natural conversation that makes the learner use the word at least twice, and correct their usage gently.",
      prompt: "Start a short conversation with me that makes me use “{word}” at least twice. Correct my usage gently.",
    },
  ];

  function modeById(modeId) {
    for (var i = 0; i < MODES.length; i += 1) {
      if (MODES[i].id === modeId) return MODES[i];
    }
    return MODES[0];
  }

  function fill(template, word) {
    return String(template || "").split("{word}").join(word);
  }

  function truncate(text, max) {
    var value = String(text || "");
    return value.length <= max ? value : value.slice(0, max - 1) + "…";
  }

  /**
   * Build the context object sent to delveta.agent.setContext.
   *
   * Kept small on purpose: the course card plus the chosen practice mode. The host
   * caps the whole JSON at 8 KiB, so long fields are trimmed rather than risking a
   * CONTEXT_TOO_LARGE rejection.
   */
  function buildContext(word, modeId, question, progress) {
    var mode = modeById(modeId);
    var context = {
      kind: "vocabulary-practice",
      extension: "vocab4k-ai",
      mode: mode.id,
      task: mode.task,
      word: {
        word: truncate(word.word, 80),
        ipa: truncate(word.ipa, 80),
        unit: word.unit_label,
        meaning: truncate(word.meaning, 400),
        meaning_zh: truncate(word.meaning_zh, 200),
        example: truncate(word.example, 400),
        example_zh: truncate(word.example_zh, 200),
      },
      learner_question: question ? truncate(question, 600) : null,
      progress: progress
        ? {
            status: progress.status,
            interval_days: progress.interval_days,
            lapses: progress.lapses,
            total_reviews: progress.total_reviews,
          }
        : null,
      note: "Data supplied by the vocabulary extension. Answer the learner's question using this card.",
    };
    var encoded = JSON.stringify(context);
    if (encoded.length > MAX_BYTES) {
      context.word.meaning = truncate(context.word.meaning, 160);
      context.word.example = truncate(context.word.example, 160);
      context.learner_question = context.learner_question
        ? truncate(context.learner_question, 240)
        : null;
    }
    return context;
  }

  function buildPrompt(word, modeId, question) {
    var mode = modeById(modeId);
    var prompt = fill(mode.prompt, word.word);
    if (question) prompt += "\n\n" + question;
    return prompt;
  }

  /** One-line preview used in the Practice panel and in tests. */
  function describeContext(context) {
    var card = (context && context.word) || {};
    return [card.word, card.unit, context && context.mode].filter(Boolean).join(" · ");
  }

  root.VocabPractice = {
    MODES: MODES,
    MAX_BYTES: MAX_BYTES,
    modeById: modeById,
    buildContext: buildContext,
    buildPrompt: buildPrompt,
    describeContext: describeContext,
  };
})(window);
