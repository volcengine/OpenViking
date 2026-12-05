// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The pieces every command card is drawn with. One look across commands: the
// header says what happened (or what the card is), the facts sit in grey
// chips, a label above a bold value, the way /new shows its session, and the
// next step goes last in small grey text.

export function plain(content, style = {}) {
  return { tag: 'plain_text', content: String(content ?? ''), ...style };
}

export const heading = (content) => ({ tag: 'markdown', content: `**${content}**` });
export const note = (content) => ({ tag: 'div', text: plain(content, { text_size: 'notation', text_color: 'grey' }) });

export function table(columns, rows, { pageSize = 10, rowHeight = 'low' } = {}) {
  return {
    tag: 'table', page_size: pageSize, row_height: rowHeight,
    header_style: { background_style: 'grey', bold: true },
    columns: columns.map(([name, display_name, width]) => ({ name, display_name, data_type: 'text', ...(width ? { width } : {}) })),
    rows,
  };
}

// A value inside markdown: Lark refuses a bot message with an email address in
// it (code 230028), and a model id such as opus[1m] must show as written, so
// markdown characters go as HTML entities, which Lark card markdown renders.
function markdownValue(value) {
  return String(value ?? '—').replace(/@/g, '＠').replace(/[*_~`<>[\]]/g, (char) => `&#${char.codePointAt(0)};`);
}

// Facts as chips, at most three to a row so a phone keeps them side by side.
export function facts(pairs, { perRow = 3 } = {}) {
  const rows = [];
  for (let at = 0; at < pairs.length; at += perRow) rows.push(pairs.slice(at, at + perRow));
  return rows.map((pairs_) => ({
    tag: 'column_set', flex_mode: 'none', background_style: 'grey', horizontal_spacing: '8px',
    columns: pairs_.map(([label, value]) => ({ tag: 'column', width: 'weighted', weight: 1, elements: [
      { tag: 'markdown', content: `<font color='grey'>${label}</font>\n**${markdownValue(value)}**` }] })),
  }));
}

export function commandCard({ title, subtitle, template = 'blue', elements }) {
  return {
    schema: '2.0',
    header: { template, title: plain(title), ...(subtitle ? { subtitle: plain(subtitle) } : {}) },
    body: { vertical_spacing: 'medium', padding: '12px 12px 14px 12px', elements },
  };
}

// A change a command made: the header names the result, the chips what it
// applies to, then anything that came with it and the next step.
export function commandSummary(title, pairs, { subtitle, template, detail, footer } = {}) {
  return commandCard({ title, subtitle, template, elements: [
    ...facts(pairs),
    ...(detail ? [{ tag: 'div', text: plain(detail) }] : []),
    ...(footer ? [note(footer)] : []),
  ] });
}

// A command answered with text only: its own message, kept whole, under the
// command's name. A refusal says the command did not take effect.
export function commandFeedback(command, { ok, text }) {
  return commandCard({
    title: command.name ? `/${command.name}` : '命令',
    subtitle: ok ? undefined : '没有生效', template: ok ? 'blue' : 'orange',
    elements: [{ tag: 'div', text: plain(text) }],
  });
}
