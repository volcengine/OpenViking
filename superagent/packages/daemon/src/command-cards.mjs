// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

export function plain(content, style = {}) {
  return { tag: 'plain_text', content: String(content ?? ''), ...style };
}

// Header colours, by what the card says. Every command card shares these, so
// a colour means the same thing on each: nothing changed (a view, a no-op),
// done, needs a look, or broken.
export const TONE = { neutral: 'indigo', done: 'green', attention: 'orange', failed: 'red' };

// The header icon every command card carries (card-icons.mjs).
export const COMMAND_CARD_ICON = 'ov-logo';

// Lark refuses a bot message with an email address in it (code 230028), and
// card markdown would read what people wrote as markup: a card shows every @
// as a full-width ＠ and takes the angle brackets out of free text.
export function cardText(value) {
  return String(value ?? '').replace(/@/g, '＠');
}
const md = (value) => cardText(value).replace(/</g, '＜').replace(/>/g, '＞');
const grey = (text) => `<font color='grey'>${text}</font>`;

export const heading = (content) => ({ tag: 'markdown', content: `**${md(content)}**` });
export const note = (content) => ({ tag: 'div', text: plain(content, { text_size: 'notation', text_color: 'grey' }) });
export const text = (content) => ({ tag: 'div', text: plain(content) });
export const markdown = (content) => ({ tag: 'markdown', content });

export function table(columns, rows, { pageSize = 10, rowHeight = 'low' } = {}) {
  return {
    tag: 'table', page_size: pageSize, row_height: rowHeight,
    header_style: { background_style: 'grey', bold: true },
    columns: columns.map(([name, display_name, width]) => ({ name, display_name, data_type: 'text', ...(width ? { width } : {}) })),
    rows,
  };
}

// A few short facts side by side on a grey strip: a small grey label over a
// bold value, and optionally a line of detail under it. Stays in one row on a
// phone; meant for up to three or four values that fit a column.
export function factStrip(facts) {
  return { tag: 'column_set', flex_mode: 'none', background_style: 'grey', horizontal_spacing: '8px',
    columns: facts.map(([label, value, detail]) => ({ tag: 'column', width: 'weighted', weight: 1, elements: [
      { tag: 'markdown', content: `${grey(md(label))}\n**${md(value ?? '—')}**${detail ? `\n${md(detail)}` : ''}` }] })) };
}

// Facts that are long or many, one per line: a grey label, then the value.
export function factLines(facts) {
  return { tag: 'markdown', content: facts.map(([label, value]) => `${grey(md(label))}　${md(value ?? '—')}`).join('\n') };
}

// A list entry: a bold key, an optional coloured tag, a title, and a grey line
// of detail under it. What a table row becomes where a table would not fit.
export function entry({ key, tag = null, title = '', detail = '' }) {
  const head = [`**${md(key)}**`, ...(tag ? [`<text_tag color='${tag[1]}'>${md(tag[0])}</text_tag>`] : []), md(title)].filter(Boolean).join(' ');
  return { tag: 'markdown', content: detail ? `${head}\n${grey(md(detail))}` : head };
}

// The strip picks itself for a handful of short values; anything else is lines.
export function factsBlock(facts) {
  const short = facts.length <= 3 && facts.every(([, value]) => String(value ?? '').length <= 28);
  return short ? factStrip(facts) : factLines(facts);
}

export function commandCard({ title, subtitle, template = TONE.neutral, elements, update = false }) {
  return {
    schema: '2.0',
    ...(update ? { config: { update_multi: true } } : {}),
    header: { template, title: plain(title), ...(subtitle ? { subtitle: plain(subtitle) } : {}) },
    body: { vertical_spacing: 'medium', padding: '12px 12px 14px 12px', elements },
  };
}

// The answer to a command that changed (or kept) one thing: the title says what
// happened, the facts what is set now.
export function commandSummary(title, facts, { template, detail, footer } = {}) {
  return commandCard({ title, template, elements: [
    ...(facts.length ? [factsBlock(facts)] : []),
    ...(detail ? [text(detail)] : []),
    ...(footer ? [note(footer)] : []),
  ] });
}

// Preserve the command's own message, including error details and next steps.
export function commandFeedback(command, { ok, text }) {
  return commandCard({
    title: command.name ? `/${command.name}` : '命令帮助',
    template: ok ? TONE.neutral : TONE.attention,
    elements: [{ tag: 'div', text: plain(text) }],
  });
}
