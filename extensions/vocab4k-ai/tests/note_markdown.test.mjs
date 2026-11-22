import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const markdown = require("../ui/note_markdown.js");

test("an empty note renders nothing", () => {
  assert.equal(markdown.render(""), "");
  assert.equal(markdown.render("   \n\n "), "");
  assert.equal(markdown.render(null), "");
});

test("raw HTML is escaped, never rendered", () => {
  const html = markdown.render('<script>alert("x")</script>');
  assert.equal(html, "<p>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;</p>");
  assert.equal(html.includes("<script>"), false);
});

test("headings, emphasis, inline code and line breaks", () => {
  assert.equal(markdown.render("## Meaning"), "<h2>Meaning</h2>");
  assert.equal(markdown.render("**strong** and *soft*"), "<p><strong>strong</strong> and <em>soft</em></p>");
  assert.equal(markdown.render("use `ease` here"), "<p>use <code>ease</code> here</p>");
  assert.equal(markdown.render("line one\nline two"), "<p>line one<br>line two</p>");
});

test("code spans are not reformatted as emphasis", () => {
  assert.equal(markdown.render("`a * b * c`"), "<p><code>a * b * c</code></p>");
});

test("only http(s) and mailto links become anchors", () => {
  assert.equal(
    markdown.render("[docs](https://example.com/a?b=1)"),
    '<p><a href="https://example.com/a?b=1" target="_blank" rel="noopener noreferrer">docs</a></p>'
  );
  const unsafe = markdown.render("[click](javascript:alert(1))");
  assert.equal(unsafe.includes("<a "), false);
  assert.equal(unsafe.includes("javascript:"), true);
});

test("fenced code is escaped and kept verbatim", () => {
  const html = markdown.render("```js\nconst a = 1 < 2;\n```");
  assert.equal(html, "<pre><code>const a = 1 &lt; 2;</code></pre>");
});

test("unordered, ordered lists and blockquotes", () => {
  assert.equal(markdown.render("- one\n- two"), "<ul><li>one</li><li>two</li></ul>");
  assert.equal(markdown.render("1. one\n2. two"), "<ol><li>one</li><li>two</li></ol>");
  assert.equal(markdown.render("> quoted"), "<blockquote>quoted</blockquote>");
});

test("a rule and mixed blocks keep their order", () => {
  assert.equal(
    markdown.render("# Title\n\nfirst\n\n---\n\nsecond"),
    "<h1>Title</h1><p>first</p><hr><p>second</p>"
  );
});
