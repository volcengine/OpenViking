// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import readline from 'node:readline';
import { stripVTControlCharacters } from 'node:util';
import { list, t } from './i18n.mjs';
import { SYMBOLS, padEnd, rowsOf, spinner, styler, width, wrapText } from './ui.mjs';

// Terminal questions for `ovsa setup`. On a TTY: arrow keys move, space ticks
// a box, enter confirms, and an answered question folds into one line. On a
// colour terminal the questions are drawn with symbols and colour. Without a
// TTY (piped input): numbered choices read one line at a time, plain text, so
// a script can still answer.
//
// While `navigable` is on, ← (or Esc) leaves a question with GoBack, for the
// caller to go back a step, and → answers it as Enter would. In a text field
// both only act while nothing is typed, so typing is never interrupted.

const ESC = '\x1b[';

const NOTHING_TYPED = () => t('没有收到输入，再输一次（输入会显示成 *）', 'Nothing came through; type it again (it shows as *)');
const atLeast = (min) => t(`至少选 ${min} 项`, `Choose at least ${min}`);
// The row a choice starts on, -1 for none: a single choice with nothing chosen.
const startRow = (initial, enabled, multiple) => (!multiple && initial.length === 0 ? -1
  : enabled.includes(initial[0]) ? initial[0] : enabled[0]);
// The row `step` away, round the ends; from none, the first or the last.
const rowBeside = (cursor, step, enabled) => enabled[
  ((cursor < 0 && step < 0 ? 0 : enabled.indexOf(cursor)) + step + enabled.length) % enabled.length];
const CHOOSE_FIRST = () => t('还没选：先用 ↑↓ 移到要选的那一行，再按回车', 'Nothing chosen yet: move to a row with ↑↓, then press Enter');

function choiceLines(choices, render) {
  return choices.flatMap((choice, index) => {
    const line = render(choice, index);
    return choice.blankBefore ? ['', line] : [line];
  });
}

let graphemes;
const plainText = (text) => stripVTControlCharacters(text).replace(/\r\n?/g, '\n').replace(/[^\S\n]/g, ' ')
  .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');

function plainRows(text, limit) {
  graphemes ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const rows = [];
  for (const line of plainText(text).split('\n')) {
    let row = '';
    let used = 0;
    for (const { segment } of graphemes.segment(line)) {
      let cells = 0;
      for (const character of segment) {
        if (character === '\u200d' || character === '\ufe0e' || character === '\ufe0f') continue;
        cells += character <= '~' ? 1 : 2;
      }
      if (segment.length > 1) cells = Math.max(2, cells);
      if (cells > limit) return null;
      if (used + cells > limit) {
        rows.push(row);
        row = '';
        used = 0;
      }
      row += segment;
      used += cells;
    }
    rows.push(row);
  }
  return rows;
}

function numberedLines(choices) {
  return choiceLines(choices, (choice, index) => {
    const hint = choice.hint ? `  ${choice.hint}` : '';
    return `  ${index + 1}) ${choice.label}${hint}${choice.disabled ? t('（不可选）', ' (unavailable)') : ''}`;
  });
}

function numberPrompt(multiple, min) {
  if (!multiple) return t('输入编号', 'Number');
  return min === 0 ? t('输入编号，多个用逗号分隔（0 为全不选）', 'Numbers, separated by commas (0 selects none)')
    : t('输入编号，多个用逗号分隔', 'Numbers, separated by commas');
}

function numberedAnswer(value, choices, multiple, min, { staticMenu = false } = {}) {
  if (multiple && min === 0 && value.trim() === '0') return { values: [] };
  const numbers = value.split(/[\s,，]+/).filter(Boolean).map(Number);
  if (numbers.some((number) => !Number.isInteger(number) || !choices[number - 1] || choices[number - 1].disabled)) {
    return { error: t('编号无效', 'No such choice') };
  }
  if (!multiple && numbers.length !== 1) {
    return { error: numbers.length ? t('只能选一项', 'Choose one') : t('还没选：输入一个编号', 'Nothing chosen yet: type a number') };
  }
  const unique = [...new Set(numbers)];
  if ((staticMenu ? unique : numbers).length < min) return { error: atLeast(min) };
  return { values: unique.sort((left, right) => left - right).map((number) => choices[number - 1].value) };
}

// How a secret shows, while it is typed and once it is answered: one short mask
// on one line, however long the secret is. `tail` shows its last characters, so
// the owner can check a pasted key against the page it came from; it is for
// long generated keys only, never for a password someone made up, and a value
// too short to be such a key keeps every character hidden.
const MASK = '******';
const TAIL_FROM = 16;
const MASK_LIMIT = 15;
// The `tail` of a key a service generated: an API key, a bot token, an app secret.
export const KEY_TAIL = 5;

export function maskSecret(value, { tail = 0, typing = false } = {}) {
  const chars = [...String(value ?? '')];
  if (tail > 0 && chars.length >= TAIL_FROM) return `${MASK}${chars.slice(-tail).join('')}`;
  return typing ? '*'.repeat(Math.min(chars.length, MASK_LIMIT)) : MASK;
}

export class PromptAborted extends Error {
  constructor() {
    super('setup cancelled');
    this.name = 'PromptAborted';
  }
}

// `notice`, when given, says why: the caller shows it where it goes back to.
export class GoBack extends Error {
  constructor(notice = null) {
    super('back');
    this.name = 'GoBack';
    this.notice = notice;
  }
}

export class Prompter {
  constructor({ input = process.stdin, output = process.stdout, env = process.env, setupWizard = false } = {}) {
    this.input = input;
    this.output = output;
    this.env = env;
    this.setupWizard = setupWizard;
    this.tty = Boolean(input.isTTY && typeof input.setRawMode === 'function');
    this.s = styler(output, env);
    // Drawn questions need both ends to be a terminal, with colour.
    this.fancy = this.tty && Boolean(output.isTTY) && this.s.enabled;
    this.lines = null;
    this.transcript = [];
    // The first row of the questions' region, when something above it is
    // pinned (setup's banner); null when the questions just scroll.
    this.pageTop = null;
    this.navigable = false;
    // How many questions have been asked, so a caller can tell whether a
    // step asked anything (going back skips steps that only informed).
    this.asked = 0;
    if (this.tty) readline.emitKeypressEvents(input);
  }

  get columns() {
    return this.output.columns || 80;
  }

  get lowColorWizard() {
    return this.setupWizard && this.fancy && this.s.depth < 24;
  }

  beginQuestion() {
    if (this.setupWizard && this.asked && this.tty && this.output.isTTY) this.write('\n');
    this.asked += 1;
  }

  // What stays on screen is written and recorded, so the questions can be
  // drawn again after going back (rewind) or after another program took the
  // screen (redraw). A question being answered is only drawn.
  write(text) {
    this.output.write(text);
    this.transcript.push(text);
  }

  draw(text) {
    this.output.write(text);
  }

  mark() {
    return this.transcript.length;
  }

  // Takes the screen back to how it was at `mark`, as if what came after
  // had never been shown. With a known top row (the questions' region below
  // the pinned banner) it clears the region and draws the record again;
  // otherwise it clears the rows written since, or the screen when they no
  // longer fit on it, or when `whole` says the screen holds more than the
  // record (a code to scan was drawn there).
  rewind(mark, { whole = false } = {}) {
    const removed = this.transcript.splice(mark).join('');
    if (!this.fancy) return;
    const top = this.pageTop?.();
    if (top) {
      this.draw(`${ESC}${top};1H${ESC}J${this.transcript.join('')}`);
      return;
    }
    if (whole) {
      this.draw(`${ESC}H${ESC}J${this.transcript.join('')}`);
      return;
    }
    if (!removed) return;
    const rows = rowsOf(removed.endsWith('\n') ? removed.slice(0, -1) : removed, this.columns) - (removed.endsWith('\n') ? 0 : 1);
    if (rows < (this.output.rows ?? 24)) this.draw(`\r${rows > 0 ? `${ESC}${rows}A` : ''}${ESC}J`);
    else this.draw(`${ESC}H${ESC}J${this.transcript.join('')}`);
  }

  // The record drawn again from the top of the questions' region.
  redraw() {
    const top = this.fancy && this.pageTop?.();
    if (top) this.draw(`${ESC}${top};1H${ESC}J${this.transcript.join('')}`);
  }

  // A heading for a part of the flow, with its step when there are several.
  section(title, { step, total } = {}) {
    if (!this.fancy) {
      this.write(`\n── ${title} ──\n`);
      return;
    }
    const counter = step ? ` ${this.s.gray(`${step}/${total}`)}` : '';
    const used = width(title) + (step ? width(` ${step}/${total}`) : 0) + 5;
    const rule = '━'.repeat(Math.max(4, Math.min(this.columns, 64) - used));
    this.write(`\n${this.s.gradient('━━')} ${this.s.bold(title)}${counter} ${this.s.gradient(rule)}\n`);
  }

  // The rows of a line that starts with a mark, the later ones under its text.
  beside(mark, text) {
    return `  ${mark} ${wrapText(text, this.columns - 5).join('\n    ')}\n`;
  }

  info(text) {
    this.write(this.fancy ? this.beside(this.s.gray(SYMBOLS.info), text) : `  ${text}\n`);
  }

  warn(text) {
    this.write(this.fancy ? this.beside(this.s.yellow(SYMBOLS.warn), text) : `  ⚠ ${text}\n`);
  }

  success(text) {
    this.write(this.fancy ? this.beside(this.s.green(SYMBOLS.done), text) : `  ${text}\n`);
  }

  // Something to take in before the question under it is answered: a heading
  // that stands out, and what there is to know as [name, text] rows beside a bar.
  notice(title, rows) {
    const { s } = this;
    const names = Math.max(...rows.map(([name]) => width(name))) + 2;
    const lines = rows.flatMap(([name, text]) => wrapText(text, Math.max(20, this.columns - 5 - names))
      .map((row, index) => [index ? ' '.repeat(names) : padEnd(name, names), row]));
    this.write(this.fancy
      ? `\n  ${s.yellow(SYMBOLS.warn)} ${this.lowColorWizard ? s.bold(title) : s.yellow(s.bold(title))}\n${lines.map(([name, row]) => `  ${s.yellow(SYMBOLS.bar)} ${s.bold(name)}${row}\n`).join('')}\n`
      : `\n⚠ ${title}\n${lines.map(([name, row]) => `  ${name}${row}\n`).join('')}\n`);
  }

  // A spinner while something runs; see ui.spinner.
  spin(text) {
    return spinner(this.output, text, { env: this.env, indent: '  ', commit: (line) => this.write(line) });
  }

  async nextLine() {
    this.lines ??= readline.createInterface({ input: this.input, terminal: false })[Symbol.asyncIterator]();
    const { value, done } = await this.lines.next();
    if (done) throw new PromptAborted();
    return value.trim();
  }

  // Resolves with the result of onKey once it returns something other than
  // undefined; raw mode is held only for the duration of one question.
  keys(onKey, { back = true } = {}) {
    return new Promise((resolve, reject) => {
      const finish = (error, value) => {
        this.input.off('keypress', handler);
        this.input.setRawMode(false);
        this.input.pause();
        if (error) reject(error); else resolve(value);
      };
      const handler = (str, key = {}) => {
        if (key.ctrl && key.name === 'c') { finish(new PromptAborted()); return; }
        if (this.navigable && back && key.name === 'escape') { finish(new GoBack()); return; }
        try {
          const value = onKey(str, key);
          if (value !== undefined) finish(null, value);
        } catch (error) {
          finish(error);
        }
      };
      // The listener comes first: keys already waiting are delivered as soon as
      // the stream is resumed, and none of them may be dropped.
      this.input.on('keypress', handler);
      this.input.setRawMode(true);
      this.input.resume();
    });
  }

  // While something else runs: resolves true once `key` is pressed, false
  // when stop() is called first. Keys in `also` run their callback and keep
  // watching, and so does `onBack` for ← and Esc. Without a TTY it never fires.
  watchKey(key, { also = {}, onBack = null } = {}) {
    if (!this.tty) return { pressed: new Promise(() => {}), stop() {} };
    let settle;
    const pressed = new Promise((resolve) => { settle = resolve; });
    const handler = (str, info = {}) => {
      if (info.ctrl && info.name === 'c') { stop(); process.kill(process.pid, 'SIGINT'); return; }
      if (str === key) { settle(true); stop(); return; }
      if (onBack && (info.name === 'left' || info.name === 'escape')) { onBack(); return; }
      if (str && also[str]) also[str]();
    };
    const stop = () => {
      this.input.off('keypress', handler);
      this.input.setRawMode(false);
      // Deliberately no pause(): on Windows a read resumed after one that was
      // paused can go quiet, and the next question then takes nothing while the
      // console still echoes the keys - the answer only counts once anything
      // else is typed. The question that follows takes the stream over anyway.
      settle(false);
    };
    this.input.setRawMode(true);
    this.input.resume();
    this.input.on('keypress', handler);
    return { pressed, stop };
  }

  // ← in navigable mode: leave the question. Otherwise the key does nothing.
  back() {
    if (this.navigable) throw new GoBack();
  }

  // Clears the rows just drawn (the cursor is on the last of them, or just
  // below them after a newline) and writes the folded answer line.
  fold(rows, question, answer, { below = false } = {}) {
    const up = below ? rows : rows - 1;
    this.draw(`\r${up > 0 ? `${ESC}${up}A` : ''}${ESC}J`);
    const value = this.lowColorWizard ? this.s.bold(answer) : this.s.accent(answer);
    this.write(`${this.s.green(SYMBOLS.done)} ${question} ${this.s.gray('·')} ${value}\n`);
  }

  // A question left with ←: it disappears, and the caller rewinds to where
  // it goes back to.
  abandon(error, rows, question, { below = false } = {}) {
    if (!(error instanceof GoBack)) return;
    if (!this.fancy) {
      if (!below) this.draw('\n');
      return;
    }
    const up = below ? rows : rows - 1;
    this.draw(`\r${up > 0 ? `${ESC}${up}A` : ''}${ESC}J`);
  }

  // A masked line (maskSecret), so typing or a paste is visibly received; asks
  // again rather than accept nothing. `tail` shows the last characters of a
  // long key, `label` is the question's short name for its folded line, and
  // `validate` can refuse a value the way text() does.
  async secret(question, { tail = 0, label = question, validate = () => null } = {}) {
    if (!this.tty) return this.text(question, { validate });
    this.beginQuestion();
    for (;;) {
      const prompt = this.fancy ? `${this.s.accent(SYMBOLS.active)} ${this.s.bold(question)} ${this.s.accent('›')} ` : `? ${question}: `;
      this.draw(prompt);
      let buffer = '';
      let shown = '';
      // The mask changes shape as it grows, so the line is drawn again: once
      // for a paste, whose characters arrive as one burst of keys, so that a
      // pasted key does not pass through its tail character by character.
      let scheduled = null;
      const draw = () => {
        clearImmediate(scheduled);
        scheduled = null;
        const next = maskSecret(buffer, { tail, typing: true });
        if (next === shown) return;
        const up = rowsOf(`${prompt}${shown}`, this.columns) - 1;
        this.draw(`\r${up > 0 ? `${ESC}${up}A` : ''}${ESC}J${prompt}${next}`);
        shown = next;
      };
      const typed = () => { scheduled ??= setImmediate(draw); };
      const value = await this.keys((str, key) => {
        if (key.name === 'left' && !buffer) return this.back();
        if (key.name === 'return' || key.name === 'enter') {
          draw();
          if (!this.fancy) this.draw('\n');
          return buffer.trim();
        }
        if (key.name === 'backspace') {
          if (buffer) { buffer = [...buffer].slice(0, -1).join(''); typed(); }
          return undefined;
        }
        if (str && !key.ctrl && !key.meta && str >= ' ') { buffer += str; typed(); }
        return undefined;
      }).catch((error) => {
        clearImmediate(scheduled);
        this.abandon(error, rowsOf(prompt, this.columns), label);
        throw error;
      });
      const problem = value ? validate(value) : NOTHING_TYPED();
      if (this.fancy) {
        const rows = rowsOf(`${prompt}${shown}`, this.columns);
        this.fold(rows, label, value ? this.s.gray(maskSecret(value, { tail })) : '');
        if (!problem) return value;
        this.write(`  ${this.s.yellow(SYMBOLS.warn)} ${problem}\n`);
        continue;
      }
      if (!problem) return value;
      this.write(`  ${problem}\n`);
    }
  }

  // `label` is the question's short name for its folded line.
  async text(question, { initial = '', validate = () => null, label = question } = {}) {
    this.beginQuestion();
    for (;;) {
      const hint = initial ? ` (${initial})` : '';
      const prompt = this.fancy
        ? `${this.s.accent(SYMBOLS.active)} ${this.s.bold(question)}${this.s.gray(hint)} ${this.s.accent('›')} `
        : `? ${question}${hint}: `;
      this.draw(prompt);
      let answer;
      if (this.tty) {
        let buffer = '';
        answer = await this.keys((str, key) => {
          if (key.name === 'left' && !buffer) return this.back();
          // → with nothing typed takes the value in brackets, as Enter does.
          const forward = key.name === 'right' && !buffer && this.navigable;
          if (forward || key.name === 'return' || key.name === 'enter') {
            if (!this.fancy) this.draw('\n');
            return buffer;
          }
          if (key.name === 'backspace') {
            if (buffer) {
              const last = [...buffer].at(-1);
              buffer = [...buffer].slice(0, -1).join('');
              const columns = width(last);
              this.draw(`${'\b'.repeat(columns)}${' '.repeat(columns)}${'\b'.repeat(columns)}`);
            }
            return undefined;
          }
          if (str && !key.ctrl && !key.meta && str >= ' ') { buffer += str; this.draw(str); }
          return undefined;
        }).catch((error) => {
          this.abandon(error, rowsOf(prompt, this.columns), label);
          throw error;
        });
      } else {
        answer = await this.nextLine();
        this.draw('\n');
      }
      const value = answer.trim() || initial;
      const problem = validate(value);
      if (this.fancy) {
        const rows = rowsOf(`${prompt}${answer}`, this.columns);
        if (!problem) {
          this.fold(rows, label, value || this.s.gray(t('（空）', '(empty)')));
          return value;
        }
        this.fold(rows, label, this.s.red(answer.trim() || t('（空）', '(empty)')));
        this.write(`  ${this.s.yellow(SYMBOLS.warn)} ${problem}\n`);
        continue;
      }
      if (!problem) return value;
      this.write(`  ${problem}\n`);
    }
  }

  // y/n is typed and then submitted, as text() is: the key shows on screen and
  // only Enter answers, so a slip of the finger can be corrected. ← and → act
  // while nothing is typed, as they do in a text field.
  async confirm(question, initial = true) {
    if (this.fancy) {
      this.beginQuestion();
      const hint = initial ? 'Y/n' : 'y/N';
      const prompt = `${this.s.accent(SYMBOLS.active)} ${this.s.bold(question)} ${this.s.gray(`(${hint})`)} ${this.s.accent('›')} `;
      this.draw(prompt);
      let typed = '';
      let answer;
      try {
        answer = await this.keys((str, key) => {
          if (key.name === 'left' && !typed) return this.back();
          const forward = key.name === 'right' && !typed && this.navigable;
          // Enter with nothing typed takes the value in brackets.
          if (forward || key.name === 'return' || key.name === 'enter') return typed ? /^y/i.test(typed) : initial;
          if (key.name === 'backspace') {
            if (typed) { typed = ''; this.draw('\b \b'); }
            return undefined;
          }
          // The last y/n typed wins, so the answer can be changed before Enter.
          if (str && !key.ctrl && !key.meta && /^[yn]$/i.test(str)) {
            if (typed) this.draw('\b \b');
            typed = str;
            this.draw(str);
          }
          return undefined;
        });
      } catch (error) {
        this.abandon(error, rowsOf(prompt, this.columns), question);
        throw error;
      }
      this.fold(rowsOf(`${prompt}${typed}`, this.columns), question, answer ? t('是', 'yes') : t('否', 'no'));
      return answer;
    }
    const answer = await this.text(`${question} ${initial ? '[Y/n]' : '[y/N]'}`, {
      validate: (value) => (value === '' || /^(y|yes|n|no)$/i.test(value) ? null : t('请输入 y 或 n', 'Type y or n')),
    });
    return answer === '' ? initial : /^y/i.test(answer);
  }

  // choices: [{ label, value, hint?, disabled?, blankBefore? }]. `initial: null` starts with
  // none chosen, for an answer Enter alone must not give. `back: false` for a
  // question with nothing before it: ← and Esc do nothing there. `footer`:
  // one line under the choices while the question is open (an address in it
  // is a link on a terminal that draws them); it goes when it is answered.
  // `later`: a promise of the same choices with more to say, for what takes
  // time to find out: the question does not wait for it on a terminal, and
  // shows it when it comes.
  async select(question, choices, { initial = 0, label, back, footer = '', later = null } = {}) {
    const [value] = await this.pick(question, choices, { multiple: false, initial: initial === null ? [] : [initial], label, back, footer, later });
    return value;
  }

  async multiselect(question, choices, { initial = [], min = 1, label } = {}) {
    return this.pick(question, choices, { multiple: true, initial, min, label });
  }

  async pick(question, first, { multiple, initial = [], min = 1, label = question, back = true, footer = '', later = null }) {
    let choices = !this.tty && later ? await later.catch(() => first) : first;
    const enabled = choices.map((choice, index) => (choice.disabled ? -1 : index)).filter((index) => index >= 0);
    if (enabled.length === 0) throw new Error(`${question}: nothing to choose from`);
    const selected = new Set(initial.filter((index) => enabled.includes(index)));
    this.beginQuestion();
    if (!this.tty) return this.pickByNumber(question, choices, { multiple, selected, min, footer });
    if (this.fancy) return this.pickDrawn(question, choices, { multiple, selected, min, enabled, initial, label, back, footer, later });

    let cursor = startRow(initial, enabled, multiple);
    const help = multiple ? t('（↑↓ 移动，空格勾选，回车确认）', ' (↑↓ move, space ticks, Enter confirms)')
      : choices.length === 1 ? t('（回车确认）', ' (Enter confirms)')
        : t('（↑↓ 移动，回车确认）', ' (↑↓ move, Enter confirms)');
    const lines = () => choiceLines(choices, (choice, index) => {
      const pointer = index === cursor ? '❯' : ' ';
      const box = multiple ? (selected.has(index) ? '[x] ' : '[ ] ') : '';
      const hint = choice.hint ? `  ${choice.hint}` : '';
      return choice.disabled ? `  ${box}${choice.label}${hint}` : `${pointer} ${box}${choice.label}${hint}`;
    }).concat(footer ? [`  ${footer}`] : []);
    let open = true;
    let note = '';
    let typed = '';
    let frame = null;
    let scheduled;
    const changed = () => !frame || scheduled !== undefined || frame.columns !== this.output.columns || frame.height !== this.output.rows;
    const defaults = () => (multiple ? [...selected] : cursor < 0 ? [] : [cursor]).map((index) => index + 1).join(',');
    const status = () => {
      const numbers = defaults();
      return `${note ? `${note}\r\n` : ''}${multiple ? `>${cursor + 1} ` : ''}${numberPrompt(multiple, min)}${numbers ? ` (${numbers})` : ''}: ${typed}`;
    };
    const redraw = (refresh = false) => {
      if (!this.setupWizard) {
        const body = lines();
        const start = frame ? `${ESC}${body.length + frame.noted}A${ESC}0J` : `? ${question}${help}\n${ESC}?25l`;
        this.draw(`${start}${body.join('\n')}\n${note ? `  ${note}\n` : ''}`);
        frame = { noted: Number(Boolean(note)) };
        return;
      }
      const reset = changed();
      clearTimeout(scheduled);
      scheduled = undefined;
      const { columns, rows: height } = this.output;
      const canDraw = !typed && this.output.isTTY && Number.isInteger(columns) && columns >= 10 && Number.isInteger(height) && height > 0;
      const title = canDraw && plainRows(`? ${question}${help}`, columns - 1);
      const body = title && plainRows([...lines(), ...(note ? [`  ${note}`] : [])].join('\n'), columns - 1);
      const fits = body && title.length + body.length < height;
      const previous = frame?.count;
      if (fits) {
        const start = !reset && previous ? `\r${ESC}${previous}A${ESC}0J`
          : `${frame ? '\r\n' : ''}${title.join('\r\n')}\r\n`;
        this.draw(`${start}${previous ? '' : `${ESC}?25l`}${body.join('\r\n')}\r\n`);
      } else {
        const list = reset || previous || refresh
          ? plainText([`? ${question}`, ...numberedLines(choices), ...(footer ? [`  ${footer}`] : [])].join('\n')).replaceAll('\n', '\r\n') + '\r\n' : '';
        this.draw(`${frame ? '\r\n' : ''}${previous ? `${ESC}?25h` : ''}${list}${status()}`);
      }
      frame = { columns, height, count: fits ? body.length : 0 };
    };
    const resize = () => {
      clearTimeout(scheduled);
      scheduled = setTimeout(() => { if (open) redraw(); }, 160);
    };
    const move = (step) => { cursor = rowBeside(cursor, step, enabled); };
    try {
      if (this.setupWizard) this.output.on('resize', resize);
      redraw();
      later?.then((next) => {
        if (!open) return;
        choices = next;
        if (!this.setupWizard) note = '';
        if (scheduled === undefined) redraw(true);
      }, () => {});
      return await this.keys((str, key) => {
        if (this.setupWizard && changed()) redraw();
        const submit = key.name === 'return' || key.name === 'enter' || (key.name === 'right' && this.navigable);
        if (frame.count === 0) {
          if (str && (/^[0-9,，]$/.test(str) || (typed && str === ' '))) {
            note = '';
            typed += str;
            this.draw(str);
            return undefined;
          }
          if (typed && key.name === 'backspace') {
            typed = typed.slice(0, -1);
            redraw();
            return undefined;
          }
          if (submit) {
            const answer = numberedAnswer(typed || defaults(), choices, multiple, min, { staticMenu: true });
            if (!answer.error) return answer.values;
            note = answer.error;
            typed = '';
            redraw();
            return undefined;
          }
          if (typed) return undefined;
        }
        note = '';
        if (key.name === 'up' || key.name === 'k') { move(-1); redraw(); return undefined; }
        if (key.name === 'down' || key.name === 'j') { move(1); redraw(); return undefined; }
        if (key.name === 'left') return back ? this.back() : undefined;
        if (multiple && key.name === 'space') {
          if (selected.has(cursor)) selected.delete(cursor); else selected.add(cursor);
          redraw();
          return undefined;
        }
        if (submit) {
          if (cursor < 0) { note = CHOOSE_FIRST(); redraw(); return undefined; }
          if (!multiple) return [choices[cursor].value];
          if (selected.size < min) { note = atLeast(min); redraw(); return undefined; }
          return [...selected].sort((a, b) => a - b).map((index) => choices[index].value);
        }
        return undefined;
      }, { back });
    } finally {
      open = false;
      if (this.setupWizard) this.output.off('resize', resize);
      clearTimeout(scheduled);
      this.draw(frame?.count === 0 ? '\r\n' : `${ESC}?25h`);
    }
  }

  // The colour version of a choice list: labels in a column, hints beside
  // them, unavailable rows dimmed; once answered it folds into one line.
  // Every row is marked with a square: in a single choice the filled one is
  // the row Enter takes, in a multiselect the ticked rows. The cursor is the
  // highlighted row, one bar as wide as the widest row, so nothing else
  // (no pointer) has to say where it is.
  async pickDrawn(question, first, { multiple, selected, min, enabled, initial, label: short, back, footer, later }) {
    const { s } = this;
    let choices = first;
    let cursor = startRow(initial, enabled, multiple);
    let note = '';
    const readable = this.lowColorWizard ? String : s.gray;
    const hintOf = (choice) => (choice.hint ? `  ${choice.hint}` : '');
    const footerLine = footer
      ? `   ${readable(footer.replace(/https?:\/\/\S+/g, (url) => s.link(url, url)))}` : '';
    const help = readable([
      ...(choices.length > 1 ? [t('↑↓ 移动', '↑↓ move')] : []),
      ...(multiple ? [t('空格勾选', 'space ticks')] : []),
      t('回车确认', 'enter confirms'),
      ...(this.navigable && back ? [t('← 返回', '← back')] : []),
    ].join(' · '));
    const block = () => {
      const labelWidth = Math.max(...choices.map((choice) => width(choice.label)));
      // Mark, space, label column and hint; the bar adds a space either side
      // and stays inside the terminal when the rows fit in it.
      const barWidth = Math.min(Math.max(...choices.map((choice) => 2 + labelWidth + width(hintOf(choice)))),
        Math.max(1, (this.columns || 80) - 4));
      const rows = choiceLines(choices, (choice, index) => {
        const here = index === cursor;
        const on = multiple ? selected.has(index) : here;
        // The label column is padded only where a hint follows it, or in the bar.
        const label = choice.hint || here ? padEnd(choice.label, labelWidth) : choice.label;
        if (here) {
          // Plain text inside the highlight: a colour's reset would end it.
          const hint = padEnd(hintOf(choice), barWidth - 2 - labelWidth);
          return `  ${s.inverse(` ${on ? SYMBOLS.boxOn : SYMBOLS.boxOff} ${s.bold(label)}${hint} `)}`;
        }
        const hint = choice.hint ? `  ${readable(choice.hint)}` : '';
        if (choice.disabled) return `   ${s.gray(`${SYMBOLS.boxOff} ${label}`)}${hint}`;
        return `   ${on ? s.accent(SYMBOLS.boxOn) : s.gray(SYMBOLS.boxOff)} ${label}${hint}`;
      });
      return [
        `${s.accent(SYMBOLS.active)} ${s.bold(question)}  ${help}`,
        ...rows,
        ...(footerLine ? [footerLine] : []),
        ...(note ? [`  ${s.yellow(SYMBOLS.warn)} ${note}`] : []),
      ].join('\n');
    };
    let drawn = block();
    this.draw(`${ESC}?25l${drawn}\n`);
    const redraw = () => {
      const rows = rowsOf(drawn, this.columns);
      drawn = block();
      this.draw(`${ESC}${rows}A${ESC}J${drawn}\n`);
    };
    let open = true;
    later?.then((next) => { if (open) { choices = next; redraw(); } }, () => {});
    const move = (step) => { cursor = rowBeside(cursor, step, enabled); };
    try {
      const values = await this.keys((str, key) => {
        if (key.name === 'up' || key.name === 'k') { move(-1); note = ''; redraw(); return undefined; }
        if (key.name === 'down' || key.name === 'j') { move(1); note = ''; redraw(); return undefined; }
        if (key.name === 'left') return back ? this.back() : undefined;
        if (multiple && key.name === 'space') {
          if (selected.has(cursor)) selected.delete(cursor); else selected.add(cursor);
          note = '';
          redraw();
          return undefined;
        }
        if (key.name === 'return' || key.name === 'enter' || (key.name === 'right' && this.navigable)) {
          if (cursor < 0) { note = CHOOSE_FIRST(); redraw(); return undefined; }
          if (!multiple) return [cursor];
          if (selected.size < min) { note = atLeast(min); redraw(); return undefined; }
          return [...selected].sort((a, b) => a - b);
        }
        return undefined;
      }, { back }).catch((error) => {
        this.abandon(error, rowsOf(drawn, this.columns), short, { below: true });
        throw error;
      });
      this.fold(rowsOf(drawn, this.columns), short, list(values.map((index) => choices[index].label)), { below: true });
      return values.map((index) => choices[index].value);
    } finally {
      open = false;
      this.draw(`${ESC}?25h`);
    }
  }

  async pickByNumber(question, choices, { multiple, selected, min, footer = '' }) {
    this.write(`? ${question}\n`);
    this.write(`${numberedLines(choices).join('\n')}\n`);
    if (footer) this.write(`  ${footer}\n`);
    const fallback = [...selected].map((index) => index + 1).join(',');
    const answer = await this.text(numberPrompt(multiple, min), {
      initial: fallback,
      validate: (value) => numberedAnswer(value, choices, multiple, min).error ?? null,
    });
    return numberedAnswer(answer, choices, multiple, min).values;
  }

  close() {
    this.lines?.return?.();
    // A key watcher leaves the input open for the question after it.
    this.input.pause();
  }
}
