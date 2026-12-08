import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";

import { LineReader, createUi, splitKeys, textWidth } from "./tui.mjs";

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

/** A raw-mode UI on a console of `rows` x `columns` (either may be undefined: not a TTY). */
function sizedUi({ rows, columns, lang = "en" } = {}) {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => input;
  const output = new EventEmitter();
  output.rows = rows;
  output.columns = columns;
  output.text = "";
  output.write = (chunk) => { output.text += chunk; return true; };
  const ui = createUi({ input, output, interactive: true, raw: true, lang });
  const press = async (...keys) => {
    for (const key of keys) {
      input.write(key);
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return { ui, output, press };
}

/** Each redraw as its lines; checks it moved up exactly over the block before it. */
function frames(text) {
  // The title line is drawn once; hiding and showing the cursor is not a line.
  const body = text.slice(text.indexOf("\n") + 1).replace(/\u001b\[\?25[lh]/gu, "");
  const parts = body.split(/\u001b\[(\d+)A/u);
  const result = [];
  for (let i = 0; i < parts.length; i += 2) {
    const lines = parts[i].replace(/\u001b\[J/gu, "").split("\n").slice(0, -1).map((line) => line.replace(/^\r\u001b\[K/u, ""));
    if (i > 0) assert.equal(Number(parts[i - 1]), result.at(-1).length, "moved up over the previous block");
    result.push(lines);
  }
  return result;
}

const harnessRows = (n) => {
  const rows = Array.from({ length: n }, (_, i) => ({ label: `Tool ${i + 1}`, checked: i === 0, note: "\uff08\u5df2\u68c0\u6d4b\u5230\uff09" }));
  return [...rows, { kind: "add", label: "Other compatible command (advanced)..." }];
};

async function runChecklist({ rows, columns, keys }) {
  const { ui, output, press } = sizedUi({ rows, columns });
  const list = harnessRows(16);
  const done = ui.checklist({ title: "Select", hint: "(hint)", footer: "a: check all", rows: () => list,
    toggle: () => {}, all: () => {}, add: async () => null, hasSelection: () => true });
  await press(...keys, "q"); // Enter on the + row would open the add prompt
  await done;
  return output;
}

test("a checklist taller than the window scrolls a window of rows around the cursor", async () => {
  const output = await runChecklist({ rows: 15, columns: 60, keys: Array(12).fill("\u001b[B") });
  const all = frames(output.text);
  assert.equal(all.length, 13);
  all.forEach((lines, step) => {
    assert.ok(lines.length <= 14, `frame ${step}: ${lines.length} lines in a 15-row window`);
    assert.ok(lines.some((line) => line.startsWith(" > ") && line.includes(`Tool ${step + 1}`)), `frame ${step}: cursor row drawn`);
  });
  assert.match(all[0].at(-2), /\u2193 6 more below/u);
  assert.equal(all[0][0], "", "nothing above at the start");
  assert.match(all[12][0], /\u2191 2 more above/u, "moving past the bottom edge scrolled");
  assert.match(all[12][1], /Tool 3/u);
  assert.equal(all[12].at(-1), "   a: check all");
});

test("wrapping from the top to the bottom row scrolls to the end of the list", async () => {
  const all = frames((await runChecklist({ rows: 15, columns: 60, keys: ["\u001b[A"] })).text);
  assert.match(all[1].at(-3), /^ > \+ Other compatible/u);
  assert.match(all[1][0], /\u2191 6 more above/u);
  assert.equal(all[1].at(-2), "");
});

test("a menu line wider than the window is cut to fit, Chinese included", async () => {
  const url = "https://openviking.example.internal/a/very/long/path/that/does/not/fit";
  for (const [lang, label] of [["en", "Custom URL / keep current"], ["zh", "\u81ea\u5b9a\u4e49 URL / \u4fdd\u6301\u5f53\u524d"]]) {
    const { ui, output, press } = sizedUi({ rows: 15, columns: 60, lang });
    const choice = ui.menu("\u8fde\u63a5\u5230\u54ea\u4e2a OpenViking \u670d\u52a1\uff1f", 2, ["\u81ea\u5efa / \u672c\u5730  [http://127.0.0.1:1933]", "OpenViking \u6258\u7ba1\u670d\u52a1\uff08\u8fd9\u4e00\u884c\u4e5f\u5f88\u957f\u5f88\u957f\u5f88\u957f\u5f88\u957f\u5f88\u957f\u5f88\u957f\u5f88\u957f\u5f88\u957f\uff09", `${label}  [${url}]`]);
    await press("\u001b[A", "\u001b[B", "\r");
    assert.equal(await choice, 2);
    const all = frames(output.text);
    for (const lines of all) {
      assert.equal(lines.length, 3);
      for (const line of lines) assert.ok(textWidth(line) < 60, `${lang}: ${JSON.stringify(line)} is ${textWidth(line)} columns`);
    }
    assert.match(all[0][2], new RegExp(`^ > \\(\u2022\\) ${label}  \\[https://\\S*\\.\\.\\.\\]$`, "u"));
  }
});

test("with room, or without a known size, menus and checklists draw as before", async () => {
  const expected = (await runChecklist({ keys: ["\u001b[B"] })).text;
  assert.equal((await runChecklist({ rows: 40, columns: 120, keys: ["\u001b[B"] })).text, expected);
  assert.equal((await runChecklist({ rows: 0, columns: 0, keys: ["\u001b[B"] })).text, expected);
  assert.ok(!expected.includes("more below") && !expected.includes("\u001b[J"));
  assert.equal(frames(expected)[0].length, 18);

  const options = ["English", "\u4e2d\u6587"];
  const plain = sizedUi();
  const big = sizedUi({ rows: 40, columns: 120 });
  for (const { ui, press } of [plain, big]) {
    const choice = ui.menu("Language / \u8bed\u8a00", 0, options);
    await press("\u001b[B", "\r");
    assert.equal(await choice, 1);
  }
  assert.equal(big.output.text, plain.output.text);
  assert.ok(plain.output.text.endsWith("\u001b[2A\r\u001b[K   ( ) English\n\r\u001b[K > (\u2022) \u4e2d\u6587\n\u001b[?25h"));
});

// The reflow estimate counted · — • … and the arrows two columns, so in an English console a line that did not wrap
// counted two rows, the cursor went one line above the block and the clear erased the title.
test("a resize moves up no further than the block, whatever ambiguous-width characters its lines hold", async () => {
  const { ui, output, press } = sizedUi({ rows: 40, columns: 30 });
  // The cursor line " > (•) •••• a — b … c" is 21 columns in a Western console, 28 when the bullets, dash and
  // ellipsis count two: it fits 30 columns, and after the resize to 26 it still takes one row there, not two.
  const options = ["•••• a — b … c", "two"];
  const choice = ui.menu("Pick", 0, options);
  await press();
  output.columns = 26;
  output.emit("resize");
  const tail = output.text.slice(output.text.lastIndexOf("\u001b[J") - 8);
  assert.match(tail, /\u001b\[2A\u001b\[J/u, JSON.stringify(tail));
  await press("\r");
  assert.equal(await choice, 0);
});

test("a resize redraws an open menu to the new size and the listener goes away afterwards", async () => {
  const { ui, output, press } = sizedUi({ rows: 40, columns: 120 });
  const options = Array.from({ length: 20 }, (_, i) => `Option ${i + 1}`);
  const choice = ui.menu("Pick", 0, options);
  await press();
  assert.equal(output.listenerCount("resize"), 1);
  output.rows = 8;
  output.emit("resize");
  const tail = output.text.slice(output.text.lastIndexOf("\u001b[20A"));
  assert.ok(tail.startsWith("\u001b[20A\u001b[J"), "back over the old block, then cleared");
  assert.equal(tail.split("\n").length - 1, 7);
  assert.match(tail, /\u2193 15 more below/u);
  await press("\r");
  assert.equal(await choice, 0);
  assert.equal(output.listenerCount("resize"), 0);
});
