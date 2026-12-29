// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { h } from './dom.js';
import { t } from './i18n.js';
import { storage } from './storage.js';

const historyKey = 'superagent-console-recent-runtimes';
let sequence = 0;

function recent() {
  try {
    const ids = JSON.parse(storage.getItem(historyKey));
    return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

export function rememberRuntime(id) {
  if (id) storage.setItem(historyKey, JSON.stringify([...new Set([id, ...recent()])].slice(0, 5)));
}

export function runtimeText(item, label) {
  if (item?.id !== 'pi' || item.builtIn == null) return label;
  return label + ' · ' + (item.builtIn ? t("内置") : t("独立安装"));
}

export function runtimeOptions(ids, runtimes, label, query) {
  const history = recent();
  const order = (item) => item.rank < 0 ? history.length : item.rank;
  const term = query.trim().toLowerCase();
  return [...new Set(ids)].map((id) => {
    const item = runtimes.find((entry) => entry.id === id);
    const text = runtimeText(item, label(id));
    return { id, text, available: Boolean(item?.available), rank: item?.available ? history.indexOf(id) : -1 };
  }).filter(({ id, text }) => (id + ' ' + text).toLowerCase().includes(term))
    .sort((a, b) => order(a) - order(b));
}

export function runtimePicker({ ids, runtimes, label, value, disabled, onChange }) {
  const listId = 'runtime-list-' + ++sequence;
  const trigger = h('button', { type: 'button', class: 'btn runtime-trigger', disabled,
    'aria-expanded': 'false', 'aria-controls': listId, onclick: () => menu.hidden ? open() : close() });
  const search = h('input', { role: 'combobox', 'aria-label': t("搜索 Runtime"), placeholder: t("搜索 Runtime"),
    'aria-controls': listId, 'aria-autocomplete': 'list', 'aria-expanded': 'true', autocomplete: 'off',
    oninput: render, onkeydown: navigate });
  const list = h('div', { id: listId, role: 'listbox', 'aria-label': 'Runtime' });
  const empty = h('div', { class: 'muted', role: 'status' }, t("没有匹配的 Runtime"));
  const menu = h('div', { hidden: true }, search, list, empty);
  const root = h('div', { class: 'runtime-picker', onfocusout: (event) => {
    if (!root.contains(event.relatedTarget)) close(false);
  } }, trigger, menu);
  let options;
  let active;
  function display() {
    const item = runtimes.find((entry) => entry.id === value);
    const text = runtimeText(item, label(value));
    trigger.textContent = !value || (item?.available && ids.includes(value)) ? text : t("{0}（不可启动）", text);
    trigger.setAttribute('aria-label', 'Runtime · ' + trigger.textContent);
  }
  function open() {
    menu.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    search.value = '';
    search.focus();
    render();
  }
  function close(restoreFocus = true) {
    menu.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus) trigger.focus();
  }
  function choose(id) {
    if (trigger.matches(':disabled')) return;
    close();
    if (id === value) return;
    value = id;
    display();
    onChange(id);
  }
  function highlight(index) {
    list.children[active]?.classList.remove('active');
    active = index;
    const row = list.children[index];
    if (!row) return search.removeAttribute('aria-activedescendant');
    row.classList.add('active');
    search.setAttribute('aria-activedescendant', row.id);
    row.scrollIntoView({ block: 'nearest' });
  }
  function render() {
    options = runtimeOptions(ids, runtimes, label, search.value);
    empty.hidden = options.length > 0;
    list.replaceChildren(...options.map(({ id, text, available, rank }, i) =>
      h('div', { role: 'option', id: listId + '-' + i, 'aria-selected': String(id === value),
        'aria-disabled': String(!available), onmousedown: (e) => e.preventDefault(),
        onclick: () => available && choose(id) }, text,
      !available ? h('small', {}, t("不可启动")) : rank >= 0 && h('small', {}, t("最近使用")))));
    highlight(options.findIndex((option) => option.available));
  }
  function navigate(event) {
    if (event.isComposing) return;
    if (!['Escape', 'Enter', 'ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') return close();
    if (active < 0) return;
    if (event.key === 'Enter') return choose(options[active].id);
    const step = event.key === 'ArrowDown' ? 1 : -1;
    let next = active;
    do {
      next = (next + step + options.length) % options.length;
    } while (!options[next].available);
    highlight(next);
  }
  display();
  return { root, get value() { return value; } };
}
