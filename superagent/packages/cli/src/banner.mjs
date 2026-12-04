// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { RESET, bgCode, colorDepth, fgCode, mix, scale, styler } from './ui.mjs';

// The OpenViking SuperAgent banner: an "OPENVIKING ━━━ DAEMON SETUP" header
// above the SUPERAGENT wordmark in the Vika wordmark's style: the "ANSI
// Shadow" font Vika was drawn in, solid letters in the sail gradient (pink ->
// violet -> sky and back to pink) with the font's ╗║╝ strokes as a shadow the
// same colour at 62%. Terminals of 85 columns or more get the font as is; 80
// column ones a 79-column cut with narrower U, G, N and T. Both are 6 rows.
// The solid cells are painted as background colour rather than drawn with █:
// a background fills the whole cell in every terminal, while a █ glyph is only
// as tall as the font draws it, which leaves gaps between rows under extra
// line spacing or a fallback font.
// Narrow, plain and CI runs get a single title line.

const ESC = '\x1b[';
const PRODUCT_NAME = 'OpenViking SuperAgent';
const HEADER_LEFT = 'OPENVIKING';
const HEADER_RIGHT = 'DAEMON SETUP';
const CHANNELS_FULL = 'Lark · WeChat · Slack · Telegram · QQ · Email';
const CHANNELS_SHORT = 'Lark · WeChat · Slack · TG · QQ · Mail';

// Vika's sail: pink -> orchid -> violet -> periwinkle -> sky.
const SAIL_STOPS = Object.freeze([[255, 106, 213], [199, 116, 232], [173, 140, 255], [135, 149, 232], [148, 208, 255]]);
const SHADOW_SHADE = 0.62;
const MUTED_RGB = Object.freeze([107, 118, 136]);
const RULE_RGB = Object.freeze([122, 133, 150]);

// The colour at column x, row y of a wordmark `span` columns wide: one trip
// round the sail across it, leaning a little with each row.
const sail = (x, y, span) => mix(SAIL_STOPS, x / span + y * 0.03, { cycle: true });

// "ANSI Shadow" letters, 6 rows; together 85 columns.
const FONT_SHADOW = Object.freeze({
  S: ['███████╗', '██╔════╝', '███████╗', '╚════██║', '███████║', '╚══════╝'],
  U: ['██╗   ██╗', '██║   ██║', '██║   ██║', '██║   ██║', '╚██████╔╝', ' ╚═════╝ '],
  P: ['██████╗ ', '██╔══██╗', '██████╔╝', '██╔═══╝ ', '██║     ', '╚═╝     '],
  E: ['███████╗', '██╔════╝', '█████╗  ', '██╔══╝  ', '███████╗', '╚══════╝'],
  R: ['██████╗ ', '██╔══██╗', '██████╔╝', '██╔══██╗', '██║  ██║', '╚═╝  ╚═╝'],
  A: [' █████╗ ', '██╔══██╗', '███████║', '██╔══██║', '██║  ██║', '╚═╝  ╚═╝'],
  G: [' ██████╗ ', '██╔════╝ ', '██║  ███╗', '██║   ██║', '╚██████╔╝', ' ╚═════╝ '],
  N: ['███╗   ██╗', '████╗  ██║', '██╔██╗ ██║', '██║╚██╗██║', '██║ ╚████║', '╚═╝  ╚═══╝'],
  T: ['████████╗', '╚══██╔══╝', '   ██║   ', '   ██║   ', '   ██║   ', '   ╚═╝   '],
});

// The 79-column cut: U, G and N a column narrower, T two.
const FONT_NARROW = Object.freeze({
  ...FONT_SHADOW,
  U: ['██╗  ██╗', '██║  ██║', '██║  ██║', '██║  ██║', '╚█████╔╝', ' ╚════╝ '],
  G: [' █████╗ ', '██╔═══╝ ', '██║ ███╗', '██║  ██║', '╚█████╔╝', ' ╚════╝ '],
  N: ['███╗ ██╗', '████╗██║', '██╔████║', '██║╚███║', '██║ ╚██║', '╚═╝  ╚═╝'],
  T: ['██████╗', '╚═██╔═╝', '  ██║  ', '  ██║  ', '  ██║  ', '  ╚═╝  '],
});

const spell = (font) => [...'SUPERAGENT'].reduce((rows, ch) => rows.map((row, y) => row + font[ch][y]), Array(6).fill(''));
const SHADOW_ROWS = spell(FONT_SHADOW);
const NARROW_ROWS = spell(FONT_NARROW);

export const BANNER_WIDTH = [...SHADOW_ROWS[0]].length;
export const COMPACT_BANNER_WIDTH = [...NARROW_ROWS[0]].length;
export const BANNER_ROWS = SHADOW_ROWS.length + 4;

const text = (value, { rgb = null, bold = false } = {}) => [...value].map((ch) => ({ ch, rgb, bold }));
const blank = (n) => Array.from({ length: Math.max(0, n) }, () => ({ ch: ' ' }));

// The wordmark: solid cells in the sail, the font's ╗║╝ strokes darker.
function wordmarkCells(rows) {
  const span = [...rows[0]].length;
  return rows.map((line, y) => [...line].map((ch, x) => {
    if (ch === ' ') return { ch };
    const rgb = sail(x, y, span);
    return ch === '█' ? { ch, rgb, solid: true } : { ch, rgb: scale(rgb, SHADOW_SHADE) };
  }));
}

// Cell rows as strings, emitting ANSI codes only where style changes. A
// solid cell is a space on its colour; without colour it stays a █.
function render(rows, depth) {
  return rows.map((row) => {
    let line = '';
    let open = '';
    for (const cell of row) {
      const painted = cell.solid && depth >= 4;
      const code = depth >= 4
        ? `${cell.bold ? `${ESC}1m` : ''}${(painted ? bgCode : fgCode)(cell.rgb, depth)}`
        : '';
      if (code !== open) {
        line += `${open ? RESET : ''}${code}`;
        open = code;
      }
      line += painted ? ' ' : cell.ch;
    }
    return `${line}${open ? RESET : ''}`.replace(/\s+$/, '');
  });
}

// The full banner's rows, coloured for `depth` and sized for `columns`.
export function bannerLines({ depth = 24, version = '', columns = BANNER_WIDTH } = {}) {
  const wide = columns >= BANNER_WIDTH;
  const widthCols = wide ? BANNER_WIDTH : COMPACT_BANNER_WIDTH;
  const ruleWidth = Math.max(1, widthCols - HEADER_LEFT.length - HEADER_RIGHT.length - 2);
  const header = [
    ...text(`${HEADER_LEFT} `, { bold: true }),
    ...text('━'.repeat(ruleWidth), { rgb: RULE_RGB }),
    ...text(` ${HEADER_RIGHT}`, { rgb: SAIL_STOPS[0], bold: true }),
  ];

  const versionText = version ? `v${version}` : '';
  const channelLabel = versionText && CHANNELS_FULL.length + 2 + versionText.length > widthCols
    ? CHANNELS_SHORT
    : CHANNELS_FULL;
  const footerPad = versionText ? Math.max(1, widthCols - channelLabel.length - versionText.length) : 0;
  const footer = versionText
    ? [...text(channelLabel), ...blank(footerPad), ...text(versionText, { rgb: MUTED_RGB })]
    : text(channelLabel);

  return render([
    header,
    [],
    ...wordmarkCells(wide ? SHADOW_ROWS : NARROW_ROWS),
    [],
    footer,
  ], depth);
}

// The one-line title: `▲ OpenViking SuperAgent  vX`.
export function titleLine({ output = process.stdout, env = process.env, version = '' } = {}) {
  const s = styler(output, env);
  let line = `${s.paint('▲', SAIL_STOPS[0])} ${s.bold(s.gradient(PRODUCT_NAME, SAIL_STOPS, { cycle: true }))}`;
  if (version) line += s.paint(`  v${version}`, MUTED_RGB);
  return line;
}

function fullBanner(output, env) {
  const depth = colorDepth(output, env);
  return depth >= 8 && !env.CI && (output.columns ?? 0) >= COMPACT_BANNER_WIDTH && (output.rows ?? 24) > BANNER_ROWS + 2;
}

// Prints the banner (or the title line) once.
export async function playBanner({ output = process.stdout, env = process.env, version = '' } = {}) {
  if (!fullBanner(output, env)) {
    output.write(`\n${titleLine({ output, env, version })}\n\n`);
    return;
  }
  const lines = bannerLines({ depth: colorDepth(output, env), version, columns: output.columns });
  output.write(`\n${lines.join('\n')}\n\n`);
}

// The banner for setup: printed once at the top; the questions scroll below.
export async function openingBanner(options = {}) {
  await playBanner(options);
  return { release() {}, resume() {}, top: () => null };
}
