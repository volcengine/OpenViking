/**
 * Three modes, decided once by install.mjs: not interactive (--yes, or no terminal: every menu returns its
 * default); raw (both ends are terminals, keys read one by one); line (a numbered list and one line per answer,
 * also how tests drive the installer through piped stdin).
 */

import { InstallerExit } from "./errors.mjs";

const COLORS = { cyan: "\u001b[0;36m", green: "\u001b[0;32m", yellow: "\u001b[1;33m", bold: "\u001b[1m", reset: "\u001b[0m" };
const HIDE_CURSOR = "\u001b[?25l";
const SHOW_CURSOR = "\u001b[?25h";
const CLEAR_LINE = "\r\u001b[K";

/** Read a stream as a queue of chunks; `next()` resolves with text, or null at end. */
class ChunkQueue {
  constructor(stream) {
    this.stream = stream;
    this.chunks = [];
    this.waiters = [];
    this.ended = false;
    this.attached = false;
  }

  attach() {
    if (this.attached) return;
    this.attached = true;
    this.stream.setEncoding?.("utf8");
    this.stream.on("data", (chunk) => this.push(String(chunk)));
    this.stream.on("end", () => this.finish());
    this.stream.on("close", () => this.finish());
    this.stream.on("error", () => this.finish());
  }

  push(text) {
    const waiter = this.waiters.shift();
    if (waiter) waiter(text);
    else this.chunks.push(text);
  }

  finish() {
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter(null);
  }

  next() {
    this.attach();
    this.stream.resume?.();
    if (this.chunks.length) return Promise.resolve(this.chunks.shift());
    if (this.ended) return Promise.resolve(null);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  pause() {
    if (!this.waiters.length) this.stream.pause?.();
  }
}

/** Lines from a stream, `\r` stripped; null at end of input. */
export class LineReader {
  constructor(stream) {
    this.queue = new ChunkQueue(stream);
    this.buffer = "";
  }

  async readLine() {
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline !== -1) {
        const line = this.buffer.slice(0, newline).replace(/\r$/u, "");
        this.buffer = this.buffer.slice(newline + 1);
        this.queue.pause();
        return line;
      }
      const chunk = await this.queue.next();
      if (chunk === null) {
        if (this.buffer === "") return null;
        const rest = this.buffer;
        this.buffer = "";
        return rest;
      }
      this.buffer += chunk;
    }
  }
}

/** Escape sequences (`\x1b[A`), Enter (`\r`, `\n`, `\r\n` count once), and single characters. */
export function splitKeys(text) {
  const keys = [];
  let i = 0;
  while (i < text.length) {
    const rest = text.slice(i);
    const escape = /^\u001b(?:\[[0-9;]*[A-Za-z~]|O[A-Za-z])/u.exec(rest);
    if (escape) { keys.push(escape[0]); i += escape[0].length; continue; }
    if (rest.startsWith("\r\n")) { keys.push("\r"); i += 2; continue; }
    const char = String.fromCodePoint(rest.codePointAt(0));
    keys.push(char === "\n" ? "\r" : char);
    i += char.length;
  }
  return keys;
}

class KeyReader {
  constructor(stream) {
    this.stream = stream;
    this.queue = new ChunkQueue(stream);
    this.keys = [];
  }

  async readKey() {
    while (!this.keys.length) {
      const chunk = await this.queue.next();
      if (chunk === null) return null;
      this.keys.push(...splitKeys(chunk));
    }
    return this.keys.shift();
  }

  setRaw(on) {
    try { this.stream.setRawMode?.(on); } catch {}
    if (!on) this.queue.pause();
  }
}

const UP = new Set(["\u001b[A", "\u001bOA", "k"]);
const DOWN = new Set(["\u001b[B", "\u001bOB", "j"]);
const ENTER = "\r";
const CTRL_C = "\u0003";
const CTRL_D = "\u0004";
const BACKSPACE = new Set(["\u007f", "\b"]);

/** East Asian wide and fullwidth characters (CJK, Hangul, fullwidth forms, emoji) take two terminal columns. */
export function isWide(char) {
  const cp = char.codePointAt(0);
  return (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60)
    || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f) || (cp >= 0x1f900 && cp <= 0x1f9ff)
    || (cp >= 0x20000 && cp <= 0x3fffd);
}

const SGR = /(\u001b\[[0-9;?]*[A-Za-z])/u;
// Ambiguous width: a Chinese-locale console draws these two columns wide, so a line budget counts them so.
const AMBIGUOUS = /[·—•…←-↓]/u;
const columnsOf = (char) => (isWide(char) || AMBIGUOUS.test(char) ? 2 : 1);

/** Terminal columns `text` takes at most: wide characters count two, colour sequences none. */
export function textWidth(text) {
  let width = 0;
  for (const char of text.replace(new RegExp(SGR.source, "gu"), "")) width += columnsOf(char);
  return width;
}

/** The fewest columns `text` takes: ambiguous characters as one, as a Western console draws them. */
function minTextWidth(text) {
  let width = 0;
  for (const char of text.replace(new RegExp(SGR.source, "gu"), "")) width += isWide(char) ? 2 : 1;
  return width;
}

/** Cut to `max` columns with "..." (ASCII: a CJK console font draws "…" two columns wide), colours kept. */
function truncate(text, max) {
  if (textWidth(text) <= max) return text;
  let out = "";
  let width = 0;
  for (const part of text.split(SGR)) {
    if (part.startsWith("\u001b")) { out += part; continue; }
    for (const char of part) {
      const w = columnsOf(char);
      if (width + w > max - 3) return `${out}...${out.includes("\u001b") ? COLORS.reset : ""}`;
      out += char;
      width += w;
    }
  }
  return out;
}

/** A line that wrapped would throw off the redraw's count. "Label  [long value]" keeps its label and bracket. */
function fitLine(line, max) {
  if (textWidth(line) <= max) return line;
  const bracket = /^(.*  \[)(.*)\]$/u.exec(line);
  if (bracket && textWidth(bracket[1]) + 5 <= max) return `${truncate(bracket[1] + bracket[2], max - 1)}]`;
  return truncate(line, max);
}

/**
 * The rows [top, top + count) of `total` to draw in `room` lines, the cursor among them; `marked`: two of the
 * lines go to "more above / below" markers. Everything, unmarked, when it fits.
 */
function scrollWindow(total, cursor, room, top) {
  if (total <= room) return { top: 0, count: total, marked: false };
  const marked = room >= 3;
  const count = marked ? room - 2 : Math.max(1, room);
  if (cursor < top) top = cursor;
  else if (cursor >= top + count) top = cursor - count + 1;
  return { top: Math.max(0, Math.min(top, total - count)), count, marked };
}

export function createUi({ input = null, output, interactive = false, raw = false, lang = "en", color = false }) {
  const t = (en, zh) => ((typeof lang === "function" ? lang() : lang) === "zh" ? zh : en);
  const c = (name) => (color ? COLORS[name] : "");
  interactive = Boolean(interactive && input);
  const keys = interactive && raw ? new KeyReader(input) : null;
  const lines = interactive && !raw ? new LineReader(input) : null;
  let cursorHidden = false;

  const write = (text) => output.write(text);
  const hideCursor = () => { if (!cursorHidden) { write(HIDE_CURSOR); cursorHidden = true; } };
  const showCursor = () => { if (cursorHidden) { write(SHOW_CURSOR); cursorHidden = false; } };

  function restore() {
    if (keys) keys.setRaw(false);
    showCursor();
  }

  async function readKey() {
    keys.setRaw(true);
    const key = await keys.readKey();
    if (key === CTRL_C) {
      restore();
      write("\n");
      throw new InstallerExit(130, "", { quiet: true });
    }
    return key;
  }

  /**
   * Draws `lines` over the block the previous call drew (`block.widths`, one entry per line). Cursor-up stops at
   * the window's top, so callers keep the block shorter than the window; no line may wrap either. Without a size
   * (not a TTY) lines go out as they are.
   */
  function redraw(block, lines, { resized = false } = {}) {
    const cols = output.columns > 0 ? output.columns : 0;
    // A narrower window reflows each old line onto ceil(width / cols) rows. The minimum width: an ambiguous
    // character counted two columns must not add a row the console did not wrap, or the cursor lands above the
    // block and the clear erases the title (a stale line is the lesser harm).
    const up = resized && cols
      ? (block.minWidths || block.widths).reduce((sum, w) => sum + Math.max(1, Math.ceil(w / cols)), 0)
      : block.widths.length;
    if (up) write(`\u001b[${up}A`);
    if (resized || lines.length < block.widths.length) write("\u001b[J");
    const fitted = lines.map((line) => (cols ? fitLine(line, cols - 1) : line));
    for (const line of fitted) write(`${CLEAR_LINE}${line}\n`);
    block.widths = fitted.map(textWidth);
    block.minWidths = fitted.map(minTextWidth);
  }

  /** `count` rows of `total` from `top`, through `row(i)`, with markers when `view.marked`. */
  function windowLines(view, total, row) {
    const lines = [];
    const marker = (text, n) => (n > 0 ? `   ${c("cyan")}${text}${c("reset")}` : "");
    if (view.marked) lines.push(marker(t(`↑ ${view.top} more above`, `↑ 上方还有 ${view.top} 项`), view.top));
    for (let i = view.top; i < view.top + view.count; i += 1) lines.push(row(i));
    const below = total - view.top - view.count;
    if (view.marked) lines.push(marker(t(`↓ ${below} more below`, `↓ 下方还有 ${below} 项`), below));
    return lines;
  }

  /** Redraw on a window resize while a list is up; returns the detach function. */
  function onResize(draw) {
    const listener = () => draw({ resized: true });
    output.on?.("resize", listener);
    return () => output.removeListener?.("resize", listener);
  }

  function printAsk(text) {
    write(`${c("cyan")}??${c("reset")}  ${text}`);
  }

  /** Returns null at end of input, "" when not interactive. */
  async function readLine({ hidden = false } = {}) {
    if (!interactive) return "";
    if (lines) return lines.readLine();
    let value = "";
    for (;;) {
      const key = await readKey();
      if (key === null || key === CTRL_D) {
        keys.setRaw(false);
        write("\n");
        return value === "" ? null : value;
      }
      if (key === ENTER) {
        keys.setRaw(false);
        write("\n");
        return value;
      }
      if (BACKSPACE.has(key)) {
        if (value) {
          const chars = [...value];
          const removed = chars.pop();
          value = chars.join("");
          if (!hidden) write(isWide(removed) ? "\b\b  \b\b" : "\b \b");
        }
        continue;
      }
      if (key.startsWith("\u001b") || key < " ") continue;
      value += key;
      if (!hidden) write(key);
    }
  }

  /** `hidden`: the API key, not echoed. Returns null at end of input. */
  async function ask(question, { hidden = false } = {}) {
    if (!interactive) return "";
    printAsk(question);
    const answer = await readLine({ hidden });
    // The newline the hidden read swallowed.
    if (hidden && lines) write("\n");
    return answer;
  }

  /** Returns the chosen index; `quit` is the index `q` picks (default: the default index). */
  async function menu(title, def, options, { quit, hint } = {}) {
    if (!interactive) return def;
    const n = options.length;
    if (!keys) {
      write(`${c("bold")}${title}${c("reset")}\n`);
      options.forEach((option, i) => write(`  ${i + 1}) ${option}\n`));
      printAsk(`[1-${n}, ${t("default", "默认")} ${def + 1}]: `);
      const reply = await lines.readLine();
      const number = /^[0-9]+$/u.test(reply ?? "") ? Number(reply) : 0;
      return number >= 1 && number <= n ? number - 1 : def;
    }
    write(`${c("bold")}${title}  ${c("cyan")}${hint || t("(↑/↓ to choose, Enter to confirm)", "（↑/↓ 选择，回车确认）")}${c("reset")}\n`);
    hideCursor();
    let cursor = def;
    let top = 0;
    const block = { widths: [] };
    const draw = (how) => {
      // One line stays free for the cursor below the block.
      const view = scrollWindow(n, cursor, output.rows > 0 ? output.rows - 1 : Infinity, top);
      top = view.top;
      redraw(block, windowLines(view, n, (i) => (i === cursor
        ? ` ${c("cyan")}>${c("reset")} (${c("green")}•${c("reset")}) ${options[i]}`
        : `   ( ) ${options[i]}`)), how);
    };
    const detach = onResize(draw);
    try {
      for (;;) {
        draw();
        const key = await readKey();
        if (key === null) return cursor;
        if (UP.has(key)) cursor = (cursor + n - 1) % n;
        else if (DOWN.has(key)) cursor = (cursor + 1) % n;
        else if (/^[1-9]$/u.test(key)) {
          // Jump only. Confirming on the digit leaves the Enter most users
          // press right after it for the next prompt to read as an empty answer.
          if (Number(key) <= n) cursor = Number(key) - 1;
        } else if (key === ENTER) return cursor;
        else if (key === "q" || key === "Q") return quit ?? def;
      }
    } finally {
      detach();
      keys.setRaw(false);
      showCursor();
    }
  }

  /**
   * rows(): [{ label, note, checked, kind? }] (kind "add" draws the "+" row); toggle(index), all(), add(index)
   * → Promise<number|null> (new cursor). Space toggles (or adds on "+"), `a` checks all, `n`/`+` adds, Enter or
   * `q` confirms when something is checked.
   */
  async function checklist({ title, hint, footer, rows, toggle, all, add, hasSelection }) {
    const drawTitle = () => write(`${c("bold")}${title}  ${c("cyan")}${hint}${c("reset")}\n`);
    drawTitle();
    hideCursor();
    let cursor = 0;
    let top = 0;
    let adding = false;
    const block = { widths: [] };
    const draw = (how) => {
      if (adding) return;
      const list = rows();
      // The footer and the cursor's line below the block are fixed.
      const view = scrollWindow(list.length, cursor, output.rows > 0 ? output.rows - 2 : Infinity, top);
      top = view.top;
      const lines = windowLines(view, list.length, (i) => {
        const row = list[i];
        const cur = i === cursor ? `${c("cyan")}>${c("reset")} ` : "  ";
        if (row.kind === "add") return ` ${cur}${c("cyan")}+${c("reset")} ${row.label}`;
        const mark = row.checked ? `[${c("green")}x${c("reset")}]` : "[ ]";
        const note = row.note ? `  ${c(row.noteColor || "yellow")}${row.note}${c("reset")}` : "";
        return ` ${cur}${mark} ${row.label}${note}`;
      });
      lines.push(`   ${c("cyan")}${footer}${c("reset")}`);
      redraw(block, lines, how);
    };
    const runAdd = async (index) => {
      keys.setRaw(false);
      showCursor();
      adding = true;
      const next = await add(index);
      adding = false;
      if (next !== null && next !== undefined) cursor = next;
      block.widths = [];
      block.minWidths = [];
      drawTitle();
      hideCursor();
    };
    const detach = onResize(draw);
    try {
      draw();
      for (;;) {
        const total = rows().length;
        const addIndex = total - 1;
        const key = await readKey();
        if (key === null) {
          if (hasSelection()) break;
          return;
        }
        if (UP.has(key)) cursor = (cursor + total - 1) % total;
        else if (DOWN.has(key)) cursor = (cursor + 1) % total;
        else if (key === " ") {
          if (cursor === addIndex) await runAdd(cursor);
          else toggle(cursor);
        } else if (key === "a" || key === "A") all();
        else if (key === "n" || key === "N" || key === "+") {
          cursor = addIndex;
          await runAdd(cursor);
        } else if (key === ENTER) {
          if (cursor === addIndex) await runAdd(cursor);
          else if (hasSelection()) break;
        } else if (key === "q" || key === "Q") {
          if (hasSelection()) break;
        }
        const now = rows().length;
        if (cursor >= now) cursor = now - 1;
        draw();
      }
    } finally {
      detach();
      keys.setRaw(false);
      showCursor();
    }
  }

  return Object.freeze({
    interactive,
    raw: Boolean(keys),
    t,
    printAsk,
    ask,
    readLine,
    menu,
    checklist,
    restore,
    color: (name) => c(name),
  });
}
