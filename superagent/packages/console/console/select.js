// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The console's own select: a button and a listbox. Native selects are not used anywhere.

import { h } from './dom.js';

const SVG = 'http://www.w3.org/2000/svg';
export function checkMark() {
  const el = document.createElementNS(SVG, 'svg');
  el.setAttribute('viewBox', '0 0 24 24');
  el.setAttribute('aria-hidden', 'true');
  el.append(document.createElementNS(SVG, 'path'));
  el.firstChild.setAttribute('d', 'm5 12.5 4.5 4.5L19 7.5');
  return el;
}

export function chevronIcon() {
  const el = document.createElementNS(SVG, 'svg');
  el.setAttribute('class', 'select-caret');
  el.setAttribute('viewBox', '0 0 24 24');
  el.setAttribute('aria-hidden', 'true');
  el.append(document.createElementNS(SVG, 'path'));
  el.firstChild.setAttribute('d', 'm7 10 5 5 5-5');
  return el;
}

// A wheel can move a new row under a stationary mouse. Only follow those
// pointer crossings during wheel input, never during keyboard scrolling.
export function trackOptionPointer(list, activate) {
  let wheeling = false;
  function point(event) {
    const item = event.target.closest('[role=option]');
    if (event.pointerType === 'touch' || item?.parentElement !== list || item.matches('.active, [aria-disabled=true]')) return;
    activate(Array.prototype.indexOf.call(list.children, item));
  }
  list.addEventListener('pointermove', point);
  list.addEventListener('wheel', () => { wheeling = true; }, { passive: true });
  list.addEventListener('pointerover', (event) => { if (wheeling) point(event); });
  const stopWheel = () => { wheeling = false; };
  list.addEventListener('pointerleave', stopWheel);
  list.parentElement.addEventListener('keydown', stopWheel, true);
  list.parentElement.addEventListener('input', stopWheel, true);
}

// The backdrop lives in the scrollport. Never move a hit target or scroll
// the menu when the pointer crosses a partially visible row.
export function highlightOption(list, item, pointer = false) {
  const previous = list.querySelector('.active');
  previous?.classList.remove('active');
  if (!item) {
    list.classList.remove('option-highlight');
    return;
  }
  item.classList.add('active');
  if (!pointer) item.scrollIntoView({ block: 'nearest' });
  // Snap after filtering or a keyboard jump past the visible rows.
  if (!previous || previous.offsetTop < list.scrollTop || previous.offsetTop >= list.scrollTop + list.clientHeight) {
    list.classList.remove('option-highlight');
  }
  if (!item.offsetHeight) return;
  list.style.setProperty('--option-y', item.offsetTop + 'px');
  list.style.setProperty('--option-height', item.offsetHeight + 'px');
  list.classList.add('option-highlight');
}

let selectSeq = 0;
// `floating` draws the menu in the top layer, for selects inside a dialog, a drawer or any
// other box that scrolls and would clip it.
export function createSelect({ label, options, value = options[0]?.[0] ?? '', onChange, className = '', iconFor, placeholder, renderLabel, floating = false }) {
  const id = `ui-select-${++selectSeq}`;
  let current = value;
  const caption = h('span', { class: 'select-value', id: `${id}-value` });
  const trigger = h('button', {
    type: 'button', class: 'select-trigger', 'aria-haspopup': 'listbox',
    'aria-expanded': 'false', 'aria-controls': `${id}-menu`, 'aria-label': label, 'aria-describedby': caption.id,
  }, caption, chevronIcon());
  const menu = h('ul', {
    class: 'select-menu', id: `${id}-menu`, role: 'listbox', 'aria-label': label, tabindex: '-1', hidden: true,
  });
  const el = h('div', { class: `ui-select ${className}`.trim() }, trigger, menu);
  // Browsers without popovers keep the ordinary menu under the trigger.
  let layered = false;
  // A label around the select forwards clicks to its button, which would reopen the menu.
  menu.addEventListener('click', (event) => event.preventDefault());
  let items = [];

  const activeIndex = () => items.findIndex((item) => item.classList.contains('active'));
  const isDisabled = (index) => Boolean(options[index]?.[2]?.disabled);
  function setActive(index, step = 1, pointer = false) {
    if (!items.length) return;
    let at = ((index % items.length) + items.length) % items.length;
    for (let tried = 0; tried < items.length && isDisabled(at); tried += 1) {
      at = ((at + step) % items.length + items.length) % items.length;
    }
    if (isDisabled(at)) return;
    highlightOption(menu, items[at], pointer);
    menu.setAttribute('aria-activedescendant', items[at].id);
  }
  const selected = () => options.find(([v]) => v === current);
  const selectedLabel = () => selected()?.[1] ?? placeholder ?? options[0]?.[1] ?? '';
  function sync() {
    const match = selected() ?? (placeholder === undefined ? options[0] : null);
    const text = selectedLabel();
    caption.replaceChildren(...[match && iconFor?.(match[0]), renderLabel?.(text, current) ?? document.createTextNode(text)].filter(Boolean));
    caption.title = text;
    items.forEach((item, i) => item.setAttribute('aria-selected', String(options[i][0] === current)));
  }
  function place() {
    const at = (el.closest('.suggest-field') ?? trigger).getBoundingClientRect();
    const bounds = el.closest('.settings-modal, .settings-flow')?.getBoundingClientRect();
    if (bounds && (at.bottom <= Math.max(0, bounds.top) || at.top >= Math.min(innerHeight, bounds.bottom))) return close();
    const viewport = window.visualViewport;
    const top = viewport?.offsetTop ?? 0;
    const below = (viewport?.height ?? innerHeight) + top - at.bottom - 14;
    const up = below < Math.min(menu.scrollHeight, 320) && at.top - top - 14 > below;
    el.classList.toggle('select-up', up);
    menu.dataset.side = up ? 'above' : 'below';
    if (bounds) menu.style.width = Math.min(bounds.width - 24, Math.max(at.width, 202)) + 'px';
    menu.style.minWidth = `${at.width}px`;
    menu.style.maxWidth = `${Math.max(at.width, Math.min(360, window.innerWidth - 16))}px`;
    menu.style.maxHeight = `${Math.min(320, up ? at.top - top - 14 : below)}px`;
    menu.style.left = `${Math.max(8, Math.min(at.left, (bounds?.right ?? window.innerWidth) - menu.offsetWidth - 8))}px`;
    menu.style.top = up ? 'auto' : `${at.bottom + 6}px`;
    menu.style.bottom = up ? `${window.innerHeight - at.top + 6}px` : 'auto';
  }
  function follow(event) {
    if (!el.isConnected) close();
    else if (event.target !== menu) place();
  }
  function open() {
    if (!menu.hidden || trigger.matches(':disabled') || !items.length) return;
    closeOpenSelects(el);
    menu.hidden = false;
    layered = typeof menu.showPopover === 'function' && (floating || !!el.closest('.settings-modal, .settings-execution'));
    if (layered) {
      menu.popover = 'manual';
      menu.showPopover();
      place();
      if (menu.hidden) return;
      window.addEventListener('scroll', follow, true);
      window.addEventListener('resize', follow);
      window.visualViewport?.addEventListener('resize', follow);
    }
    trigger.setAttribute('aria-expanded', 'true');
    setActive(Math.max(0, options.findIndex(([v]) => v === current)));
    menu.focus({ preventScroll: true });
  }
  function close({ focus = false } = {}) {
    if (menu.hidden) return;
    menu.hidden = true;
    if (layered) {
      if (menu.isConnected) menu.hidePopover();
      window.removeEventListener('scroll', follow, true);
      window.removeEventListener('resize', follow);
      window.visualViewport?.removeEventListener('resize', follow);
    }
    trigger.setAttribute('aria-expanded', 'false');
    if (focus) trigger.focus();
  }
  function choose(next) {
    const changed = next !== current;
    current = next;
    sync();
    close({ focus: true });
    if (changed) onChange?.(current);
  }
  function setValue(next) {
    current = next;
    sync();
  }

  function setOptions(next, nextValue = current) {
    const active = options[activeIndex()]?.[0];
    options = next;
    current = nextValue;
    items = options.map(([optValue, text, meta], index) => {
      const disabled = Boolean(meta?.disabled);
      const hint = meta?.hint || '';
      return h('li', {
        class: `select-option ${disabled ? 'disabled' : ''}`.trim(),
        role: 'option',
        id: `${id}-opt-${index}`,
        title: hint ? `${text} · ${hint}` : text,
        ...(disabled ? { 'aria-disabled': 'true' } : {}),
        onclick: () => { if (!disabled) choose(optValue); },
      },
      h('div', { class: 'select-option-body' },
        h('b', {}, iconFor?.(optValue), renderLabel?.(text, optValue) ?? text),
        hint ? h('small', { class: 'select-option-hint' }, hint) : null),
      checkMark());
    });
    menu.classList.remove('option-highlight');
    menu.replaceChildren(...items);
    sync();
    if (menu.hidden) return;
    if (items.length) setActive(Math.max(0, options.findIndex(([v, , meta]) => v === (active ?? current) && !meta?.disabled)));
    else close({ focus: true });
  }
  function setDisabled(value) {
    if (value) close({ focus: true });
    trigger.disabled = value;
  }

  trackOptionPointer(menu, (index) => setActive(index, 1, true));
  el._closeSelect = close;
  setOptions(options);
  trigger.addEventListener('click', () => (menu.hidden ? open() : close()));
  trigger.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    open();
  });
  let typed = '', typedAt = 0;
  // Typing jumps to the next option that starts with it, as in a native select.
  function typeAhead(event) {
    if (event.key.length !== 1 || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === ' ' && event.timeStamp - typedAt > 700) return;
    typed = event.timeStamp - typedAt > 700 ? event.key.toLowerCase() : typed + event.key.toLowerCase();
    typedAt = event.timeStamp;
    const from = activeIndex() + (typed.length === 1 ? 1 : 0);
    const found = items.map((_, i) => (from + i) % items.length)
      .find((i) => !isDisabled(i) && options[i][1].toLowerCase().startsWith(typed));
    event.preventDefault();
    event.stopPropagation();
    if (found !== undefined) setActive(found);
    return true;
  }
  menu.addEventListener('keydown', (event) => {
    if (typeAhead(event)) return;
    const keys = {
      ArrowDown: () => setActive(activeIndex() + 1, 1),
      ArrowUp: () => setActive(activeIndex() - 1, -1),
      Home: () => setActive(0, 1),
      End: () => setActive(items.length - 1, -1),
      Enter: () => items[activeIndex()]?.click(),
      ' ': () => items[activeIndex()]?.click(),
      Escape: () => close({ focus: true }),
      Tab: () => close(),
    };
    const act = keys[event.key];
    if (!act) return;
    if (event.key !== 'Tab') event.preventDefault();
    event.stopPropagation();
    act();
  });

  return { el, trigger, get value() { return current; }, get label() { return selectedLabel(); }, setValue, setOptions, setDisabled };
}

export function closeOpenSelects(except) {
  for (const node of document.querySelectorAll('.ui-select')) {
    if (node !== except) node._closeSelect?.();
  }
}

// The same select for forms: the element itself carries `value` and `disabled` and fires
// `input` and `change`, so a form can treat it like any other field.
export function formSelect({ onchange, disabled = false, className = '', ...config }) {
  const control = createSelect({
    ...config, floating: true, className: `select-field ${className}`.trim(),
    onChange() {
      control.el.dispatchEvent(new Event('input', { bubbles: true }));
      control.el.dispatchEvent(new Event('change', { bubbles: true }));
    },
  });
  const { el } = control;
  const trigger = el.querySelector('.select-trigger');
  Object.defineProperties(el, {
    value: { get: () => control.value, set: (next) => control.setValue(next) },
    disabled: { get: () => trigger.disabled, set: (next) => control.setDisabled(Boolean(next)) },
  });
  el.setOptions = control.setOptions;
  el.disabled = disabled;
  if (onchange) el.addEventListener('change', onchange);
  return el;
}

// Free text with suggestions: a text field that offers matching values in the select's menu.
export function suggestField(input, label) {
  let values = [];
  const pick = formSelect({ label, options: [['', '']], value: '', className: 'select-suggest', onchange: () => {
    input.value = pick.value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
  } });
  const trigger = pick.querySelector('.select-trigger');
  // Both ways to open the menu, a click and an arrow key, first take the current suggestions.
  for (const type of ['click', 'keydown']) {
    trigger.addEventListener(type, () => pick.setOptions(values.map((name) => [name, name]), input.value), true);
  }
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowDown' || !values.length) return;
    event.preventDefault();
    trigger.click();
  });
  const el = h('div', { class: 'suggest-field' }, input, pick);
  el.setValues = (next) => {
    values = [...next];
    pick.hidden = !values.length;
  };
  return el;
}
