// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { RESET, bgCode, colorDepth, fgCode, mix, scale, styler } from './ui.mjs';

// The OpenViking SuperAgent banner: an "OPENVIKING ━━━" header above the
// SUPERAGENT wordmark in the Vika wordmark's style: the "ANSI Shadow" font
// Vika was drawn in, solid letters in the sail gradient (pink -> violet ->
// sky and back to pink) with the font's ╗║╝ strokes as a shadow the same
// colour at 62%. Terminals of 85 columns or more get the font as is; 80
// column ones a 79-column cut with narrower U, G, N and T. Both are 6 rows.
// The solid cells are painted as background colour rather than drawn with █:
// a background fills the whole cell in every terminal, while a █ glyph is only
// as tall as the font draws it, which leaves gaps between rows under extra
// line spacing or a fallback font.
// Narrow, plain and CI runs get a single title line.

const ESC = '\x1b[';
const PRODUCT_NAME = 'OpenViking SuperAgent';
const HEADER_LEFT = 'OPENVIKING';
const CHANNELS_FULL = 'Lark · WeChat · Slack · Telegram · QQ · DingTalk · Email';
const CHANNELS_SHORT = 'Lark · WeChat · Slack · TG · QQ · DingTalk · Mail';

// Vika's sail: pink -> orchid -> violet -> periwinkle -> sky.
const SAIL_STOPS = Object.freeze([[255, 106, 213], [199, 116, 232], [173, 140, 255], [135, 149, 232], [148, 208, 255]]);
const SHADOW_SHADE = 0.62;
const MUTED_RGB = Object.freeze([107, 118, 136]);
const RULE_RGB = Object.freeze([122, 133, 150]);

// The colour at column x, row y of a wordmark `span` columns wide: one trip
// round the sail across it, leaning a little with each row.
const sail = (x, y, span) => mix(SAIL_STOPS, x / span + y * 0.03, { cycle: true });

function setupSail256(column, row, span) {
  const position = column / span + row * 0.015;
  if (position <= 0.65) return mix(SAIL_STOPS, position, { cycle: true });
  if (position < 0.72) return [135, 175, 255];
  if (position < 0.81) return [175, 175, 255];
  if (position < 0.90) return [175, 135, 255];
  if (position < 0.99) return [215, 135, 255];
  return [255, 135, 255];
}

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
function wordmarkCells(rows, palette) {
  const span = [...rows[0]].length;
  return rows.map((line, y) => [...line].map((ch, x) => {
    if (ch === ' ') return { ch };
    const rgb = palette(x, y, span);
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
export function bannerLines({ depth = 24, version = '', columns = BANNER_WIDTH, setupWizard = false } = {}) {
  const wide = columns >= BANNER_WIDTH;
  const widthCols = wide ? BANNER_WIDTH : COMPACT_BANNER_WIDTH;
  // The name and a rule out to the wordmark's right edge; nothing after it.
  const ruleWidth = Math.max(1, widthCols - HEADER_LEFT.length - 1);
  const header = [
    ...text(`${HEADER_LEFT} `, { bold: true }),
    ...text('━'.repeat(ruleWidth), { rgb: RULE_RGB }),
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
    ...wordmarkCells(wide ? SHADOW_ROWS : NARROW_ROWS, setupWizard && depth === 8 ? setupSail256 : sail),
    [],
    footer,
  ], setupWizard && depth === 4 ? 0 : depth);
}

// The one-line title: `▲ OpenViking SuperAgent  vX`.
export function titleLine({ output = process.stdout, env = process.env, version = '', setupWizard = false } = {}) {
  const s = styler(output, env);
  const name = setupWizard && s.depth === 4 ? s.paint(PRODUCT_NAME, [188, 63, 188]) : s.gradient(PRODUCT_NAME, SAIL_STOPS, { cycle: true });
  let line = `${s.paint('▲', SAIL_STOPS[0])} ${s.bold(name)}`;
  if (version) line += s.paint(`  v${version}`, MUTED_RGB);
  return line;
}

function fullBanner(output, env, setupWizard) {
  const depth = colorDepth(output, env);
  return depth >= (setupWizard ? 4 : 8) && !env.CI && (output.columns ?? 0) >= COMPACT_BANNER_WIDTH && (output.rows ?? 24) > BANNER_ROWS + 2;
}

// Prints the banner (or the title line) once.
export async function playBanner({ output = process.stdout, env = process.env, version = '', setupWizard = false } = {}) {
  if (!fullBanner(output, env, setupWizard)) {
    output.write(`\n${titleLine({ output, env, version, setupWizard })}\n\n`);
    return;
  }
  const lines = bannerLines({ depth: colorDepth(output, env), version, columns: output.columns, setupWizard });
  output.write(`\n${lines.join('\n')}\n\n`);
}

// The banner for setup: printed once at the top; the questions scroll below.
export async function openingBanner(options = {}) {
  await playBanner({ ...options, setupWizard: true });
  return { release() {}, resume() {}, top: () => null };
}
