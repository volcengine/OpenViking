// SPDX-License-Identifier: AGPL-3.0
import { read } from './workspace.mjs';
import { color, table } from './components.mjs';
import { imageSize } from 'image-size';
import * as D from 'docx';

function paragraph(text, options = {}) {
  return new D.Paragraph({ spacing: { after: 140 }, ...options, text: String(text) });
}

function cellText(value) {
  if (!['string', 'number', 'boolean'].includes(typeof value)) throw Error('Expected a scalar table cell');
  return String(value);
}

function math(value, depth = 0) {
  if (depth > 20) throw Error('Equation too deep');
  if (typeof value === 'string' || Number.isFinite(value)) return [new D.MathRun(String(value))];
  const nested = v => math(v, depth + 1);
  if (Array.isArray(value) && value.length) return value.flatMap(nested);
  if (!value || Object.keys(value).length !== 1) throw Error('Invalid equation');
  if (value.sqrt != null) return [new D.MathRadical({ children: nested(value.sqrt) })];
  const [kind, pair] = Object.entries(value)[0];
  if (!Array.isArray(pair) || pair.length !== 2) throw Error('Expected an equation pair');
  const [a, b] = pair.map(nested);
  if (kind === 'fraction') return [new D.MathFraction({ numerator: a, denominator: b })];
  if (kind === 'power') return [new D.MathSuperScript({ children: a, superScript: b })];
  if (kind === 'sub') return [new D.MathSubScript({ children: a, subScript: b })];
  throw Error('Invalid equation operator');
}

function block(item, ink) {
  if (item.math != null) return new D.Paragraph({ children: [new D.Math({ children: math(item.math) })] });
  if (typeof item === 'string') return paragraph(item);
  if (item.heading) {
    const level = item.level ?? 1;
    if (![1, 2, 3, 4, 5, 6].includes(level)) throw Error('Invalid heading level');
    return paragraph(item.heading, { heading: D.HeadingLevel['HEADING_' + level], keepNext: true });
  }
  if (item.pageBreak) return new D.Paragraph({ children: [new D.PageBreak()] });
  if (item.bullets) return item.bullets.map(t => paragraph(t, { bullet: { level: 0 } }));
  if (item.toc) return new D.TableOfContents(String(item.toc), { hyperlink: true, headingStyleRange: '1-3' });
  if (item.image) {
    const data = read(item.image);
    const { type } = imageSize(data);
    if (!['png', 'jpg'].includes(type) || ![item.width, item.height].every(v => Number.isInteger(v) && v > 0 && v <= 8192))
      throw Error('Expected local PNG/JPEG and width and height');
    return new D.Paragraph({ children: [new D.ImageRun({ data, type, transformation: { width: item.width, height: item.height } })] });
  }
  if (item.runs) {
    return new D.Paragraph({ spacing: { after: 140 }, children: item.runs.map(r => new D.TextRun({
      text: cellText(r.text), bold: !!r.bold, italics: !!r.italic, color: color(r.color ?? ink),
    })) });
  }
  const rows = item.columns ? table(item) : item.rows;
  if (!rows?.[0]?.length || !rows.every(row => Array.isArray(row) && row.length === rows[0].length))
    throw Error('Expected a rectangular table or a document block');
  if (item.widths && (item.widths.length !== rows[0].length || !item.widths.every(n => Number.isInteger(n) && n > 0) ||
      item.widths.reduce((a, b) => a + b, 0) !== 100)) throw Error('Table column percentages must total 100');
  return new D.Table({ width: { size: 100, type: D.WidthType.PERCENTAGE },
    rows: rows.map((row, i) => new D.TableRow({ cantSplit: true, tableHeader: !i,
      children: row.map((value, column) => new D.TableCell({
        width: item.widths && { size: item.widths[column], type: D.WidthType.PERCENTAGE },
        children: [new D.Paragraph({ spacing: { before: 70, after: 70 }, children: [
          new D.TextRun({ text: cellText(value), bold: !i, color: !i ? 'FFFFFF' : '202930' }),
        ] })], shading: !i ? { fill: ink } : undefined,
      })) })) });
}

export async function documentBytes(job) {
  const ink = color(job.accent);
  const sections = job.sections ?? [job];
  if (!Array.isArray(sections) || !sections.length || (job.sections && job.blocks)) throw Error('Use blocks or sections');
  let count = 0;
  const doc = new D.Document({ creator: 'SuperAgent', features: { updateFields: true },
    sections: sections.map(section => {
      if (!Array.isArray(section.blocks) || !section.blocks.length) throw Error('Document needs blocks');
      const children = section.blocks.flatMap(item => block(item, ink));
      count += children.length;
      return {
        properties: section.landscape ? { page: { size: { orientation: D.PageOrientation.LANDSCAPE } } } : {},
        headers: section.header ? { default: new D.Header({ children: [paragraph(section.header)] }) } : {},
        children, footers: { default: new D.Footer({ children: [new D.Paragraph({
          alignment: D.AlignmentType.RIGHT, children: [new D.TextRun({ children: [
            section.footer ? section.footer + '   ' : '', D.PageNumber.CURRENT, ' / ', D.PageNumber.TOTAL_PAGES,
          ] })],
        })] }) },
      };
    }),
  });
  return { bytes: await D.Packer.toBuffer(doc), blocks: count };
}
