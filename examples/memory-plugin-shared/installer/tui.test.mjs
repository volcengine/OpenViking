import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";

import { LineReader, splitKeys } from "./tui.mjs";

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
