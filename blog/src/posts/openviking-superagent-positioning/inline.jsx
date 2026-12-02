import React from 'react';
import { A, InlineCode, Strong } from '../../blog-components';

// Tiny inline renderer for copy.js strings: **bold**, `code`, [text](href).
const TOKEN = /\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)/g;

export function inline(text) {
  const out = [];
  let last = 0;
  let i = 0;
  for (const m of String(text).matchAll(TOKEN)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1]) out.push(<Strong key={i}>{m[1]}</Strong>);
    else if (m[2]) out.push(<InlineCode key={i}>{m[2]}</InlineCode>);
    else out.push(<A key={i} href={m[4]} external={/^https?:/.test(m[4])}>{m[3]}</A>);
    i += 1;
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
