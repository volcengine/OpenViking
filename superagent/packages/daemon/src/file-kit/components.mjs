// SPDX-License-Identifier: AGPL-3.0
import { read, ext } from './workspace.mjs';

export const escape = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export function color(value = '17465E') {
  if (!/^[a-f0-9]{6}$/i.test(value)) throw Error('Expected six-digit RGB color');
  return value;
}

export function table(spec) {
  const { columns, items = [], blanks = 0 } = spec;
  if (!Array.isArray(columns) || !columns.length || columns.length > 256 ||
      columns.some(k => typeof k !== 'string' || !k.trim()) || spec.rows ||
      !Number.isInteger(blanks) || blanks < 0 || blanks > 10000 || !Array.isArray(items) ||
      items.some(r => !Array.isArray(r) || r.length !== columns.length)) throw Error('Invalid columns or row width');
  return [columns, ...items, ...Array.from({ length: blanks }, () => columns.map(() => ''))];
}

function seriesFor(chart) {
  const { type, labels, series } = chart;
  if (!['bar', 'line'].includes(type) || !Array.isArray(labels) || !labels.length || labels.length > 10000 ||
      labels.some(x => typeof x !== 'string' || !x.trim()) || !Array.isArray(series) ||
      !series.length || series.length > 10 || series.some(s => !s.name || typeof s.name !== 'string' ||
        !Array.isArray(s.values) || s.values.length !== labels.length || !s.values.every(Number.isFinite)))
    throw Error('Expected line or bar, labels and equally sized numeric series');
  return series.map(({ name, values }) => ({ name, labels, values }));
}

export function chartPage(chart) {
  const series = seriesFor(chart);
  const values = series.flatMap(s => s.values);
  const min = Math.min(0, ...values), max = Math.max(0, ...values) || (min ? 0 : 1);
  if (!Number.isFinite(max - min)) throw Error('Invalid axis range');
  const step = 920 / chart.labels.length;
  const y = v => 335 - (v - min) / (max - min) * 300;
  const x = i => 85 + (i + .5) * step;
  const parts = [`<path stroke="#8299AA" d="M85 35V335 M85 ${y(0)}H1005"/>`];
  for (const v of [min, max]) parts.push(`<text x="80" text-anchor="end" y="${y(v)}">${escape(v)}</text>`);
  chart.labels.forEach((label, i) => {
    if (i % Math.ceil(chart.labels.length / 10) === 0)
      parts.push(`<text x="${x(i)}" y="366" text-anchor="middle">${escape(label)}</text>`);
  });
  const legend = series.map(({ name, values }, n) => {
    const ink = chart.series[n].color ? '#' + color(chart.series[n].color) : `hsl(${(171 + n * 137) % 360},65%,34%)`;
    const width = .78 * step / series.length;
    if (chart.type === 'line') {
      const points = values.map((v, i) => `${x(i)},${y(v)}`).join(' ');
      parts.push(`<polyline stroke-width="3" fill="none" stroke="${ink}" points="${points}"/>`);
      if (values.length < 80) values.forEach((v, i) => parts.push(`<circle fill="${ink}" cx="${x(i)}" cy="${y(v)}" r="4"/>`));
    } else {
      values.forEach((v, i) => parts.push(`<rect x="${x(i) - step * .39 + n * width}" y="${Math.min(y(v), y(0))}" width="${width}" height="${Math.abs(y(v) - y(0))}" fill="${ink}"/>`));
    }
    return `<span style="color:${ink}">● ${escape(name)}</span>`;
  });
  const title = escape(chart.title);
  return `<!doctype html><meta charset="UTF-8"><meta name="viewport" content="width=device-width">
<title>${title}</title><style>body{font:16px system-ui;max-width:1050px;margin:4vw auto;color:#16324A;padding:0 16px}span{margin-right:24px}svg{width:100%;font-size:14px}</style>
<h1>${title}</h1>${legend.join('')}<svg viewBox="0 0 1040 390" role="img"><title>${title}</title>${parts.join('')}</svg>`;
}

export async function presentation(job) {
  const { default: PptxGenJS } = await import('pptxgenjs');
  const deck = new PptxGenJS();
  deck.layout = 'LAYOUT_WIDE';
  deck.author = 'SuperAgent';
  if (!Array.isArray(job.slides) || !job.slides.length || job.slides.length > 200)
    throw Error('Expected 1 to 200 slides');
  const ink = color(job.accent);
  for (const spec of job.slides) {
    const slide = deck.addSlide();
    slide.background = { color: color(spec.background ?? 'FFFFFF') };
    if (spec.title) slide.addText(String(spec.title), { x: .55, y: .28, w: 12.2, h: .8, color: ink, bold: true, fontSize: 30 });
    if (!Array.isArray(spec.elements) || !spec.elements.length) throw Error('Slide needs elements');
    for (const element of spec.elements) {
      const { x, y, w, h } = element;
      if (![x, y, w, h].every(Number.isFinite) || x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > 13.334 || y + h > 7.5)
        throw Error('Slide element out of bounds');
      const box = { x, y, w, h };
      if (element.shape) {
        if (!['rect', 'roundRect', 'ellipse', 'triangle', 'diamond', 'rightArrow', 'chevron'].includes(element.shape))
          throw Error('Unsupported shape');
        const fill = color(element.fill ?? ink);
        slide.addShape(element.shape, { ...box, fill: { color: fill }, line: { color: color(element.stroke ?? fill) } });
      } else if (typeof element.text === 'string') {
        slide.addText(element.text, { ...box, fontSize: element.size ?? 20, bold: !!element.bold, color: color(element.color ?? ink) });
      } else if (element.chart) {
        slide.addChart(element.chart.type, seriesFor(element.chart), { ...box, showLegend: true, barDir: 'col' });
      } else if (element.columns) {
        slide.addTable(table(element).map(row => row.map(String)), { ...box, autoPage: false, fontSize: 16 });
      } else if (element.image && ['.png', '.jpg', '.jpeg'].includes(ext(element.image))) {
        const format = ext(element.image) === '.png' ? 'png' : 'jpeg';
        slide.addImage({ ...box, data: `data:image/${format};base64,` + read(element.image).toString('base64') });
      } else throw Error('Unknown slide element');
    }
  }
  return deck.write({ outputType: 'nodebuffer', compression: true });
}
// Static inspection only. Never load a drawing or evaluate user code.
export function inspectLisp(source) {
  let depth = 0, quoted = false, comment = false, slash = false;
  for (const ch of source) {
    if (comment) { comment = ch !== '\n'; continue; }
    if (slash) { slash = false; continue; }
    if (quoted && ch === '\\') slash = true;
    else if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === ';') comment = true;
    else if (!quoted && ch === '(') depth++;
    else if (!quoted && ch === ')' && --depth < 0) throw Error('Unexpected closing parenthesis');
  }
  if (quoted || depth) throw Error('Unclosed string or form');
  return { staticOnly: true, commands: [...source.matchAll(/^\s*\(defun\s+c:([^\s()]+)/gim)].map(m => m[1]) };
}
