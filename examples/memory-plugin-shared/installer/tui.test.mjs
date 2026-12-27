import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";

import { LineReader, createUi, splitKeys } from "./tui.mjs";

// Windows consoles and pipes end lines with CR LF.
test("CRLF input: one line per CR LF, one Enter per key press", async () => {
  const input = new PassThrough();
  const reader = new LineReader(input);
  input.end("a\r\nb");
  assert.equal(await reader.readLine(), "a");
  assert.equal(await reader.readLine(), "b", "a last line without newline");
  assert.equal(await reader.readLine(), null);
  assert.deepEqual(splitKeys("\u001b[Aj\r\n2"), ["\u001b[A", "j", "\r", "2"]);
});

// A CJK character takes two columns, so Backspace erases two; the value loses one character either way.
test("Backspace erases a wide character's two columns", async () => {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => input;
  let text = "";
  const ui = createUi({ input, output: { write: (chunk) => { text += chunk; return true; } }, interactive: true, raw: true });
  const line = ui.readLine();
  input.write("a\u5f20\uff21\u007f\u007f\u007fb\r");
  assert.equal(await line, "b");
  assert.equal(text, "a\u5f20\uff21\b\b  \b\b\b\b  \b\b\b \bb\n");
});
