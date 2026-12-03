// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

export function plain(content, style = {}) {
  return { tag: 'plain_text', content: String(content ?? ''), ...style };
}

export const heading = (content) => ({ tag: 'div', text: plain(content, { text_size: 'heading-3' }) });
export const note = (content) => ({ tag: 'div', text: plain(content, { text_size: 'notation', text_color: 'grey' }) });

export function table(columns, rows, { pageSize = 10, rowHeight = 'low' } = {}) {
  return {
    tag: 'table', page_size: pageSize, row_height: rowHeight,
    header_style: { background_style: 'grey', bold: true },
    columns: columns.map(([name, display_name, width]) => ({ name, display_name, data_type: 'text', ...(width ? { width } : {}) })),
    rows,
  };
}

export function factsTable(facts) {
  return table([['label', '项目', '110px'], ['value', '内容']],
    facts.map(([label, value]) => ({ label, value: String(value ?? '—') })), { rowHeight: 'auto' });
}

export function commandCard({ title, subtitle, template = 'blue', elements }) {
  return {
    schema: '2.0',
    header: { template, title: plain(title), ...(subtitle ? { subtitle: plain(subtitle) } : {}) },
    body: { vertical_spacing: 'medium', padding: '12px 12px 14px 12px', elements },
  };
}

export function commandSummary(title, facts, { subtitle, template, detail, footer } = {}) {
  return commandCard({ title, subtitle, template, elements: [
    factsTable(facts),
    ...(detail ? [{ tag: 'div', text: plain(detail) }] : []),
    ...(footer ? [note(footer)] : []),
  ] });
}

// Preserve the command's own message, including error details and next steps.
export function commandFeedback(command, { ok, text }) {
  return commandCard({
    title: command.name ? `/${command.name}` : '命令帮助',
    subtitle: ok ? undefined : '暂未完成', template: ok ? 'green' : 'orange',
    elements: [{ tag: 'div', text: plain(text) }],
  });
}
