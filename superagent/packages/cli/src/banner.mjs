// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { RESET, bgCode, colorDepth, fgCode, mix, scale, styler } from './ui.mjs';

// The OpenViking SuperAgent banner: an "OPENVIKING ━━━ DAEMON SETUP" header
// above the SUPERAGENT wordmark in the Vika wordmark's style: solid █ letters
// with a shadow down and to the right, in the sail gradient (pink -> violet
// -> sky and back to pink), the shadow the same colour at 62%. Terminals of
// 85 columns or more get the "ANSI Shadow" font Vika was drawn in (6 rows; its
// ╗║╝ strokes are the shadow); 80-column ones a 79-column half-block version
// (4 rows) whose shadow is the letters again, one pixel right and down.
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

// 6 wide x 7 tall pixel letters for the half-block wordmark (two pixels a row).
const FONT_COMPACT = Object.freeze({
  S: ['.####.', '##..##', '##....', '.####.', '....##', '##..##', '.####.'],
  U: ['##..##', '##..##', '##..##', '##..##', '##..##', '##..##', '.####.'],
  P: ['#####.', '##..##', '##..##', '#####.', '##....', '##....', '##....'],
  E: ['######', '##....', '##....', '#####.', '##....', '##....', '######'],
  R: ['#####.', '##..##', '##..##', '#####.', '##.##.', '##..##', '##..##'],
  A: ['..##..', '.####.', '##..##', '######', '##..##', '##..##', '##..##'],
  G: ['.####.', '##..##', '##....', '##.###', '##..##', '##..##', '.####.'],
  N: ['##..##', '###.##', '######', '##.###', '##..##', '##..##', '##..##'],
  T: ['######', '..##..', '..##..', '..##..', '..##..', '..##..', '..##..'],
});

const WORD = [...'SUPERAGENT'];
const SHADOW_ROWS = WORD.reduce((rows, ch) => rows.map((row, y) => row + FONT_SHADOW[ch][y]), Array(6).fill(''));
const PIXEL_ROWS = WORD.reduce((rows, ch, index) => rows.map((row, y) => row + FONT_COMPACT[ch][y] + (index < WORD.length - 1 ? '..' : '')), Array(7).fill(''));

export const BANNER_WIDTH = [...SHADOW_ROWS[0]].length;
export const COMPACT_BANNER_WIDTH = PIXEL_ROWS[0].length + 1;
export const BANNER_ROWS = SHADOW_ROWS.length + 4;

const text = (value, { rgb = null, bold = false } = {}) => [...value].map((ch) => ({ ch, rgb, bold }));
const blank = (n) => Array.from({ length: Math.max(0, n) }, () => ({ ch: ' ' }));

// The 85-column wordmark: █ in the sail, the font's own ╗║╝ strokes darker.
function shadowFontCells() {
  return SHADOW_ROWS.map((line, y) => [...line].map((ch, x) => {
    if (ch === ' ') return { ch };
    const rgb = sail(x, y, BANNER_WIDTH);
    return { ch, rgb: ch === '█' ? rgb : scale(rgb, SHADOW_SHADE) };
  }));
}

// The 79-column wordmark: square pixels, two to a cell (▀ over its
// background), the letters drawn over a darker copy one pixel right and down.
function halfBlockCells() {
  const lit = (x, y) => PIXEL_ROWS[y]?.[x] === '#';
  const pixel = (x, y) => {
    if (lit(x, y)) return sail(x, y / 2, COMPACT_BANNER_WIDTH);
    if (lit(x - 1, y - 1)) return scale(sail(x, y / 2, COMPACT_BANNER_WIDTH), SHADOW_SHADE);
    return null;
  };
  return Array.from({ length: (PIXEL_ROWS.length + 1) / 2 }, (_, row) => Array.from({ length: COMPACT_BANNER_WIDTH }, (_, x) => {
    const top = pixel(x, 2 * row);
    const bottom = pixel(x, 2 * row + 1);
    if (!top && !bottom) return { ch: ' ' };
    if (!top) return { ch: '▄', rgb: bottom };
    if (!bottom || top.join() === bottom.join()) return { ch: bottom ? '█' : '▀', rgb: top };
    return { ch: '▀', rgb: top, bg: bottom };
  }));
}

// Cell rows as strings, emitting ANSI codes only where style changes.
function render(rows, depth) {
  return rows.map((row) => {
    let line = '';
    let open = '';
    for (const cell of row) {
      const code = depth >= 4
        ? `${cell.bold ? `${ESC}1m` : ''}${fgCode(cell.rgb, depth)}${bgCode(cell.bg, depth)}`
        : '';
      if (code !== open) {
        line += `${open ? RESET : ''}${code}`;
        open = code;
      }
      line += cell.ch;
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
    ...(wide ? shadowFontCells() : halfBlockCells()),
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
