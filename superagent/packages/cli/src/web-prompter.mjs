// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { t } from './i18n.mjs';
import { GoBack, PromptAborted, maskSecret } from './prompt.mjs';
import { qrMatrix } from './qr-code.mjs';
import { stripAnsi, styler } from './ui.mjs';

// The setup Prompter for a page instead of a terminal: `ovsa setup` runs
// unchanged against it. What the terminal would show is kept as a list of
// entries, the open question waits for answer(), and a code to scan is its
// link and matrix for the page to draw. view() is the whole state as JSON;
// `version` changes whenever it does.

// The keys setup watches without naming them on screen.
const KEY_LABELS = { s: () => t('跳过', 'Skip') };

export class WebPrompter {
  constructor({ env = process.env, onChange = () => {} } = {}) {
    this.env = env;
    this.onChange = onChange;
    // Someone is there to answer and to go back, as at a terminal.
    this.tty = true;
    this.fancy = false;
    this.navigable = false;
    this.asked = 0;
    this.pageTop = null;
    this.s = styler({ isTTY: false }, { NO_COLOR: '1' });
    this.output = { isTTY: false, columns: 100, write: (text) => this.write(text) };
    this.input = { pause() {}, resume() {} };
    this.entries = [];
    this.version = 0;
    this.pending = null;
    this.watch = null;
    this.code = null;
    this.aborted = false;
    this.ids = 0;
  }

  changed() {
    this.version += 1;
    this.onChange();
  }

  view() {
    return {
      version: this.version,
      entries: this.entries,
      question: this.pending ? { ...this.pending.question, back: this.pending.question.back && this.navigable } : null,
      scan: this.code,
      keys: this.watch ? { keys: this.watch.keys, back: Boolean(this.watch.onBack) } : null,
    };
  }

  entry(kind, text, more = {}) {
    const entry = { kind, text: stripAnsi(text), ...more };
    this.entries.push(entry);
    this.changed();
    return entry;
  }

  write(text) { this.entry('text', text); }
  draw() {}
  redraw() {}
  mark() { return this.entries.length; }

  rewind(mark) {
    this.entries.splice(mark);
    this.changed();
  }

  section(title, { step, total } = {}) { this.entry('section', title, step ? { step, total } : {}); }
  info(text) { this.entry('info', text); }
  warn(text) { this.entry('warn', text); }
  success(text) { this.entry('success', text); }
  notice(title, rows) { this.entry('notice', title, { rows: rows.map((row) => row.map((part) => stripAnsi(part))) }); }

  spin(text) {
    const entry = this.entry('spin', text);
    const finish = (kind, message) => {
      if (message === null) this.entries.splice(this.entries.indexOf(entry), 1);
      else Object.assign(entry, { kind, text: stripAnsi(message ?? entry.text) });
      this.changed();
    };
    return {
      update: (next) => { entry.text = stripAnsi(next); this.changed(); },
      succeed: (message) => finish('success', message),
      fail: (message) => finish('fail', message),
      warn: (message) => finish('warn', message),
      stop: () => finish('', null),
    };
  }

  // Opens a question and waits for answer(). `read(value)` turns what the page
  // sent into the answer, or throws what to say about it.
  ask(question, read) {
    if (this.aborted) return Promise.reject(new PromptAborted());
    this.asked += 1;
    return new Promise((resolve, reject) => {
      const settle = (how, value) => {
        this.pending = null;
        this.changed();
        how(value);
      };
      this.pending = {
        question: { id: `q${this.ids += 1}`, back: true, ...question },
        read,
        resolve: (value) => settle(resolve, value),
        reject: (error) => settle(reject, error),
      };
      this.changed();
    });
  }

  // The page's answer to the open question: { question, value } or
  // { question, back: true }. An answer the question does not take leaves it
  // open with `error` set.
  answer({ question, value, back = false } = {}) {
    const pending = this.pending;
    if (!pending || pending.question.id !== question) return false;
    if (back) {
      if (pending.question.back && this.navigable) pending.reject(new GoBack());
      return true;
    }
    let read;
    try {
      read = pending.read(value);
    } catch (error) {
      pending.question.error = error.message;
      this.changed();
      return true;
    }
    this.entry('answer', read.shown, { label: stripAnsi(pending.question.short ?? pending.question.label) });
    pending.resolve(read.value);
    return true;
  }

  async text(question, { initial = '', validate = () => null, label = question } = {}) {
    return this.ask({ type: 'text', label: stripAnsi(question), short: label, initial }, (typed) => {
      const value = String(typed ?? '').trim() || initial;
      const problem = validate(value);
      if (problem) throw new Error(stripAnsi(problem));
      return { value, shown: value || t('（空）', '(empty)') };
    });
  }

  async secret(question, { tail = 0, label = question, validate = () => null } = {}) {
    return this.ask({ type: 'secret', label: stripAnsi(question), short: label }, (typed) => {
      const value = String(typed ?? '').trim();
      const problem = value ? validate(value) : t('没有收到输入', 'Nothing came through');
      if (problem) throw new Error(stripAnsi(problem));
      return { value, shown: maskSecret(value, { tail }) };
    });
  }

  async confirm(question, initial = true) {
    return this.ask({ type: 'confirm', label: stripAnsi(question), initial }, (value) => {
      if (typeof value !== 'boolean') throw new Error(t('选是或否', 'Choose yes or no'));
      return { value, shown: value ? t('是', 'Yes') : t('否', 'No') };
    });
  }

  async select(question, choices, { initial = 0, label, back = true, footer = '', later = null } = {}) {
    const [value] = await this.pick(question, choices, { multiple: false, initial: initial === null ? [] : [initial], min: 1, label, back, footer, later });
    return value;
  }

  async multiselect(question, choices, { initial = [], min = 1, label } = {}) {
    return this.pick(question, choices, { multiple: true, initial, min, label });
  }

  pick(question, choices, { multiple, initial, min, label = question, back = true, footer = '', later = null }) {
    const enabled = choices.map((choice, index) => (choice.disabled ? -1 : index)).filter((index) => index >= 0);
    if (enabled.length === 0) throw new Error(`${question}: nothing to choose from`);
    const show = (rows) => rows.map(({ label: text, hint, disabled }) => ({
      label: stripAnsi(text), ...(hint ? { hint: stripAnsi(hint) } : {}), ...(disabled ? { disabled: true } : {}),
    }));
    const shown = show(choices);
    // A single choice starts on a row unless the caller wants none chosen.
    const start = initial.filter((index) => enabled.includes(index));
    if (!multiple && initial.length && !start.length) start.push(enabled[0]);
    const asked = this.ask({
      type: multiple ? 'multiselect' : 'select', label: stripAnsi(question), short: label, choices: shown,
      initial: start, min, back, ...(footer ? { footer: stripAnsi(footer) } : {}),
    }, (value) => {
      const picked = [...new Set([value].flat())].filter((index) => index != null);
      if (!picked.every((index) => enabled.includes(index)) || (!multiple && picked.length !== 1)) {
        throw new Error(picked.length ? t('选一项', 'Choose one') : t('还没选：先点选一项', 'Nothing chosen yet: pick one first'));
      }
      if (picked.length < min) throw new Error(t(`至少选 ${min} 项`, `Choose at least ${min}`));
      picked.sort((a, b) => a - b);
      return { value: picked.map((index) => choices[index].value), shown: picked.map((index) => shown[index].label).join('、') || t('（无）', '(none)') };
    });
    const open = this.pending;
    later?.then((next) => {
      if (!open || this.pending !== open) return;
      open.question.choices = show(next);
      this.changed();
    }, () => {});
    return asked;
  }

  // Buttons instead of keys. `key` ends the wait; the keys in `also` run and
  // keep waiting, and so does `onBack`.
  watchKey(key, { also = {}, onBack = null, labels = {} } = {}) {
    let settle;
    const pressed = new Promise((resolve) => { settle = resolve; });
    if (this.aborted) {
      // Nobody is left to press anything: leave the wait the way ← would.
      if (onBack) queueMicrotask(onBack);
      return { pressed, stop() { settle(false); } };
    }
    const names = [...Object.keys(also), ...(key ? [key] : [])];
    const watch = {
      keys: names.map((name) => ({ key: name, label: stripAnsi(labels[name] ?? KEY_LABELS[name]?.() ?? name) })),
      onBack,
      press: (name) => {
        if (name === key) { settle(true); stop(); } else also[name]?.();
      },
    };
    const stop = () => {
      if (this.watch === watch) { this.watch = null; this.changed(); }
      settle(false);
    };
    this.watch = watch;
    this.changed();
    return { pressed, stop };
  }

  // A button of the open wait: { key } or { back: true }.
  press({ key, back = false } = {}) {
    if (!this.watch) return false;
    if (back) this.watch.onBack?.();
    else if (this.watch.keys.some((item) => item.key === key)) this.watch.press(key);
    else return false;
    return true;
  }

  // What qr.mjs's showScan and showPage do on a terminal: the console draws
  // the code from its matrix and offers the link, which comes first for a page
  // to confirm in the browser (`page`, with what to do there in `todo`).
  // Opening it on this machine's desktop or as an image file has no meaning
  // for a browser somewhere else.
  scan({ url, title, where, label, todo = '', page = false, stopKey = null, stopLabel = '', keys = {}, onBack = null }) {
    if (this.aborted) throw new PromptAborted();
    const code = {
      title: stripAnsi(title), url, where, status: stripAnsi(label), notes: [], page, todo: stripAnsi(todo),
      matrix: qrMatrix(url).map((row) => row.map((cell) => (cell ? '1' : '0')).join('')),
    };
    this.code = code;
    const watch = this.watchKey(stopKey, {
      also: Object.fromEntries(Object.entries(keys).map(([key, [, run]]) => [key, run])),
      labels: { ...Object.fromEntries(Object.entries(keys).map(([key, [text]]) => [key, text])), ...(stopKey ? { [stopKey]: stopLabel } : {}) },
      onBack,
    });
    return {
      imagePath: null,
      pressed: watch.pressed,
      status: (next) => { code.status = stripAnsi(next); this.changed(); },
      say: (text) => { code.notes.push(stripAnsi(text)); this.changed(); },
      stop: () => {
        if (this.code === code) this.code = null;
        watch.stop();
        this.changed();
      },
    };
  }

  // Cancels the setup: the open question is refused, every later one too, and
  // a wait that can go back does.
  abort() {
    if (this.aborted) return;
    this.aborted = true;
    this.pending?.reject(new PromptAborted());
    this.watch?.onBack?.();
  }

  close() {}
}
