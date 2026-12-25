// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

export function inputSections(value) {
  const lines = String(value ?? '').split(/\r?\n/);
  const sections = [];
  let current = null;
  for (const line of lines) {
    const message = /^(\[chat=[^\]]+\])\s*(.*)$/.exec(line);
    const daemon = /^(\[daemon (context|preferences|recall) (?:message_id|msg|event)=[^\]]+\])\s*$/.exec(line);
    const handback = /^\[task handback\] task=\S+ title=".*?" reason="(.*)"\s*$/.exec(line);
    const report = /^\[task report\] task=\S+ (?:round=\d+ )?state=\S+ /.test(line);
    if (message || daemon || handback || report) {
      const kind = message ? 'message' : daemon ? daemon[2] : handback ? 'handback' : 'report';
      current = { kind, metadata: (message ?? daemon)?.[1] ?? line, lines: [] };
      sections.push(current);
      if (message?.[2]) current.lines.push(message[2]);
      if (handback) current.lines.push(handback[1]);
    } else if (current?.kind !== 'handback' || !line.startsWith('These inputs reached that task, but it will not handle them')) {
      if (!current) {
        current = { kind: 'input', metadata: null, lines: [] };
        sections.push(current);
      }
      current.lines.push(line);
    }
  }
  return sections.map(({ kind, metadata, lines: body }) => ({ kind, metadata, body: body.join('\n').trim() }));
}

// Match the daemon marker to the message, since a turn can carry several inputs.
export function messageMemoryExcerpts(input, { messageId, eventId }) {
  const opening = /^<memory (?:who="([^"\r\n]*)" )?type="([^"\r\n]*)"(?: uri="([^"\r\n]*)")?(>| \/>)[ \t]*(?:\r?\n|$)/gm;
  const closing = /^<\/memory>[ \t]*\r?$/m;
  return inputSections(input).flatMap(({ kind, metadata, body }) => {
    if (kind !== 'preferences' && kind !== 'recall') return [];
    const marker = /^\[daemon (?:preferences|recall) (message_id|msg|event)=([^\s]+): /.exec(metadata);
    if (!marker || marker[2] !== (marker[1] === 'event' ? eventId : messageId)) return [];
    const blocks = [...body.matchAll(opening)];
    return blocks.flatMap((block, index) => {
      const [, who, type, uri, delimiter] = block;
      if (kind === 'preferences' ? type !== 'preferences' || !['owner', 'sender'].includes(who) || uri : !uri) return [];
      const content = body.slice(block.index + block[0].length, blocks[index + 1]?.index);
      const end = closing.exec(content);
      return [{
        kind, who, uri,
        text: delimiter === '>' ? content.slice(0, end?.index).trim() : '',
        clipped: delimiter === '>' && !end,
      }];
    });
  });
}
