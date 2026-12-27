// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { localeValues } from '../lark-locales.mjs';

// Outbound cards can carry private callback values, image aliases and layout
// metadata. Read only display fields, never arbitrary strings from the payload.
const MAX_TEXT_CHARS = 4000;
const list = (value) => Array.isArray(value) ? value : [];
const text = (value) => typeof value === 'string' ? value.trim() : '';

function label(node) {
  return localeValues(node?.i18n).map(text).find(Boolean) || text(node) || text(node?.content)
    || localeValues(node?.i18n_content).map(text).find(Boolean) || '';
}

function tableLines(table, add) {
  const columns = list(table.columns).filter((column) => text(column?.name)
    && ['text', 'lark_md', 'markdown', 'number', 'options'].includes(column.data_type ?? 'text'));
  if (!columns.length) return;
  const line = (cells) => { if (cells.some(Boolean)) add(cells.join(' | ')); };
  line(columns.map((column) => text(column.display_name)));
  for (const row of list(table.rows)) {
    line(columns.map(({ name, data_type }) => {
      const value = row?.[name];
      if (data_type === 'options') return list(value).map((item) => text(item?.text)).filter(Boolean).join(', ');
      return typeof value === 'number' ? String(value) : text(value);
    }));
  }
}

export function cardJournalText(card) {
  // Bound the projection even when many columns reference the same cell.
  const chars = [];
  function add(line) {
    if (!line || chars.length > MAX_TEXT_CHARS) return;
    if (chars.length) chars.push('\n');
    for (const char of line) {
      chars.push(char);
      if (chars.length > MAX_TEXT_CHARS) break;
    }
  }
  const header = (node) => {
    add(label(node?.title));
    add(label(node?.subtitle));
  };
  function visit(nodes, depth = 0) {
    if (depth > 12) return;
    for (const node of list(nodes)) {
      switch (node?.tag) {
        case 'markdown': case 'plain_text': case 'lark_md':
          add(label(node));
          break;
        case 'div':
          add(label(node.text));
          for (const field of list(node.fields)) add(label(field?.text));
          break;
        case 'collapsible_panel':
          header(node.header);
          visit(node.elements, depth + 1);
          break;
        case 'column_set':
          for (const column of list(node.columns)) visit(column?.elements, depth + 1);
          break;
        case 'note': case 'form': case 'interactive_container':
          visit(node.elements, depth + 1);
          break;
        case 'table':
          tableLines(node, add);
          break;
      }
    }
  }
  // A global translation replaces its base field only if it yields text.
  function localized(map, fallback, read) {
    const start = chars.length;
    for (const value of localeValues(map)) {
      read(value);
      if (chars.length > start) return;
    }
    read(fallback);
  }
  localized(card.i18n_header, card.header, header);
  const body = card.schema === '2.0' ? card.body : card;
  localized(body.i18n_elements, body.elements, visit);
  if (!chars.length) return null;
  const bodyText = chars.length > MAX_TEXT_CHARS ? chars.slice(0, MAX_TEXT_CHARS - 1).join('') + '…' : chars.join('');
  return '[interactive card] ' + bodyText;
}
