// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// A bounded Markdown subset, not an intent classifier or a renderer. Inspect
// the original body before mention tags are injected; never rewrite the body.
// V3: V2 plus letter-aware intraword '*' emphasis, so `a*b*c` renders as a
// post while math like `2*3*4=24` and names like `snake_case_name` stay text.
export function larkMessageFormat(text) {
  const syntax = text.replace(/\\[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~]/g, '  ')
    .replace(/<\/?(?:at|b|i|u|s)\b[^>]*>/gi, '');
  if (/!?\[[^\[\]\n]+\]\([^\s)]+(?:[ \t]+["'][^\n]*["'])?\)/.test(syntax)) return 'post';
  // A bare URL is plain text even if its path contains Markdown punctuation.
  const body = syntax.replace(/https?:\/\/[^\s<>]+/gi, (url) => `url${url.match(/[*_~`]+$/)?.[0] ?? ''}`);
  if (/^ {0,3}(?:`{3,}|~{3,})/m.test(body)
    || /^ {0,3}#{1,6}[ \t]+\S/m.test(body)
    || /^ {0,3}>[ \t]?\S/m.test(body)
    || /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+\S/m.test(body)
    || /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/m.test(body)
    || /^[^\n]+\n {0,3}(?:=+|-+)[ \t]*$/m.test(body)
    || /^ {0,3}\|?[ \t]*:?-{3,}:?[ \t]*\|[ \t]*:?-{3,}:?[^\n]*$/m.test(body)
    || /(?<!`)(`+)(?!`)([^\n]*?[^`])\1(?!`)/.test(body)
    || /(\*\*|__|~~)(?=\S)([^\n]*?\S)\1/.test(body)
    || /(?<![\w*])([*_])(?=\S)([^\n]*?\S)\1(?![\w*])/.test(body)
    || /(?<!\*)\*(?!\*)(?=\S)([^\n*]*?[\p{L}][^\n*]*?)(?<=\S)\*(?!\*)/u.test(body)) return 'post';
  return 'text';
}
