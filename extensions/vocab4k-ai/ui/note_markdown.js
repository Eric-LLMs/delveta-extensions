/* A small, dependency-free Markdown renderer for per-word notes.
 *
 * Notes are user-authored text stored in extension Storage. The renderer escapes
 * every character before it adds markup, so raw HTML in a note is always shown as
 * text. Only a deliberate subset is supported: headings, paragraphs, hard line
 * breaks, emphasis, inline code, fenced code, lists, blockquotes, rules and
 * http(s)/mailto links. Images and raw HTML are intentionally not rendered.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.VocabNoteMarkdown = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  // Inline formatting runs on already-escaped text. Code spans are pulled out first
  // so their contents are never touched by the emphasis or link rules.
  function inline(text) {
    var codes = [];
    var value = escapeHtml(text).replace(/`([^`]+)`/g, function (match, code) {
      codes.push("<code>" + code + "</code>");
      return "\u0000" + (codes.length - 1) + "\u0000";
    });
    value = value.replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g,
      function (match, label, href) {
        return '<a href="' + href + '" target="_blank" rel="noopener noreferrer">' +
          label + "</a>";
      }
    );
    value = value.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    value = value.replace(/__([^_]+)__/g, "<strong>$1</strong>");
    value = value.replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>");
    value = value.replace(/(^|[^_])_([^_]+)_/g, "$1<em>$2</em>");
    value = value.replace(/~~([^~]+)~~/g, "<del>$1</del>");
    return value.replace(/\u0000(\d+)\u0000/g, function (match, index) {
      return codes[Number(index)];
    });
  }

  function isBlockStart(line) {
    return /^```/.test(line) ||
      /^(#{1,6})\s+/.test(line) ||
      /^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line) ||
      /^>\s?/.test(line) ||
      /^\s*([-*+]|\d+\.)\s+/.test(line);
  }

  function render(markdown) {
    var source = String(markdown == null ? "" : markdown).replace(/\r\n?/g, "\n");
    if (!source.trim()) return "";
    var lines = source.split("\n");
    var out = [];
    var index = 0;

    while (index < lines.length) {
      var line = lines[index];
      if (!line.trim()) {
        index += 1;
        continue;
      }

      if (/^```/.test(line)) {
        var code = [];
        index += 1;
        while (index < lines.length && !/^```\s*$/.test(lines[index])) {
          code.push(lines[index]);
          index += 1;
        }
        if (index < lines.length) index += 1;
        out.push("<pre><code>" + escapeHtml(code.join("\n")) + "</code></pre>");
        continue;
      }

      var heading = /^(#{1,6})\s+(.*)$/.exec(line);
      if (heading) {
        var level = heading[1].length;
        out.push("<h" + level + ">" + inline(heading[2].trim()) + "</h" + level + ">");
        index += 1;
        continue;
      }

      if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
        out.push("<hr>");
        index += 1;
        continue;
      }

      if (/^>\s?/.test(line)) {
        var quote = [];
        while (index < lines.length && /^>\s?/.test(lines[index])) {
          quote.push(lines[index].replace(/^>\s?/, ""));
          index += 1;
        }
        out.push("<blockquote>" + quote.map(inline).join("<br>") + "</blockquote>");
        continue;
      }

      var listItem = /^\s*([-*+]|\d+\.)\s+/.exec(line);
      if (listItem) {
        var ordered = /^\d+\.$/.test(listItem[1]);
        var items = [];
        while (index < lines.length) {
          var next = /^\s*([-*+]|\d+\.)\s+(.*)$/.exec(lines[index]);
          if (!next) break;
          if (/^\d+\.$/.test(next[1]) !== ordered) break;
          items.push("<li>" + inline(next[2].trim()) + "</li>");
          index += 1;
        }
        out.push(
          (ordered ? "<ol>" : "<ul>") + items.join("") + (ordered ? "</ol>" : "</ul>")
        );
        continue;
      }

      var paragraph = [line];
      index += 1;
      while (index < lines.length && lines[index].trim() && !isBlockStart(lines[index])) {
        paragraph.push(lines[index]);
        index += 1;
      }
      out.push("<p>" + paragraph.map(function (part) {
        return inline(part.trim());
      }).join("<br>") + "</p>");
    }

    return out.join("");
  }

  return {
    render: render,
    escapeHtml: escapeHtml,
  };
});
