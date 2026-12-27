// SPDX-License-Identifier: AGPL-3.0
import { color, escape as xml } from './components.mjs';
import { checkPackage } from './package.mjs';

const comparisons = ['greaterThan', 'greaterThanOrEqual', 'lessThan', 'lessThanOrEqual', 'equal', 'notEqual', 'between'];
const fill = rgb => ({ type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF' + color(rgb) } });

function area(ws, ref) {
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})(?::([A-Z]{1,3})([1-9]\d{0,6}))?$/.exec(ref);
  if (!match) throw Error('Invalid cell range');
  const [, a, first, b = a, last = first] = match;
  const index = s => [...s].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
  const left = index(a), right = index(b);
  if (left > right || right > ws.columnCount || +first > +last || +last > ws.rowCount ||
      (right - left + 1) * (last - first + 1) > 100000) throw Error('Range outside data or too large');
  return { left, right, top: +first, bottom: +last };
}

export function formatSheet(ws, spec) {
  for (const rule of spec.styles ?? []) {
    const { left, right, top, bottom } = area(ws, rule.ref);
    if (rule.align && !['left', 'right', 'center'].includes(rule.align)) throw Error('Invalid alignment');
    for (let i = top; i <= bottom; i++) for (let j = left; j <= right; j++) {
      const cell = ws.getCell(i, j);
      if (rule.format) cell.numFmt = String(rule.format);
      if (rule.fill) cell.fill = fill(rule.fill);
      if (rule.align) cell.alignment = { ...cell.alignment, horizontal: rule.align };
      if (rule.bold != null || rule.color) cell.font = { ...cell.font,
        ...(rule.bold == null ? {} : { bold: !!rule.bold }),
        ...(rule.color ? { color: { argb: 'FF' + color(rule.color) } } : {}) };
    }
  }
  for (const list of ['validation', 'conditional']) for (const rule of spec[list] ?? []) {
    const { ref, operator, values } = rule;
    area(ws, ref);
    if (!comparisons.includes(operator) || !Array.isArray(values) || values.length !== (operator === 'between' ? 2 : 1) ||
        !values.every(Number.isFinite)) throw Error('Expected a numeric comparison');
    if (list === 'validation') {
      if (!['whole', 'decimal'].includes(rule.type)) throw Error('Expected whole or decimal validation');
      ws.dataValidations.add(ref, { type: rule.type, operator, formulae: values, allowBlank: true, showErrorMessage: true });
    } else {
      ws.addConditionalFormatting({ ref, rules: [{ type: 'cellIs', operator, formulae: values,
        style: { fill: fill(rule.fill ?? 'FFE5AA') } }] });
    }
  }
}

// ExcelJS does not write charts. Attach a DrawingML part only to newly generated
// sheets. Both the cached points and live references come from the same cells.
const base = 'http://schemas.openxmlformats.org';
const rel = base + '/officeDocument/2006/relationships';
const ml = base + '/drawingml/2006';
const relationships = (kind, path) =>
  `<Relationships xmlns="${base}/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/${kind}" Target="../${path}"/></Relationships>`;

function chartXml(ws, chart) {
  const { left, right, top, bottom } = area(ws, chart.ref);
  if (!['bar', 'line'].includes(chart.type) || bottom <= top || left === right || right - left > 10)
    throw Error('Chart needs a header, category column and 1–10 numeric series');
  function reference(column, first, last, kind) {
    const letter = ws.getColumn(column).letter;
    const range = "'" + ws.name.replaceAll("'", "''") + "'!$" + letter + '$' + first +
      (last === first ? '' : ':$' + letter + '$' + last);
    const points = [];
    for (let i = first; i <= last; i++) {
      const cell = ws.getCell(i, column);
      const v = cell.formula ? cell.result : cell.value;
      if (kind === 'num' ? !Number.isFinite(v) : !(typeof v === 'string' && v.trim() || Number.isFinite(v)))
        throw Error('Invalid chart data at ' + cell.address);
      points.push(`<c:pt idx="${i - first}"><c:v>${xml(v)}</c:v></c:pt>`);
    }
    const format = kind === 'num' ? '<c:formatCode>General</c:formatCode>' : '';
    return `<c:${kind}Ref><c:f>${xml(range)}</c:f><c:${kind}Cache>${format}<c:ptCount val="${points.length}"/>${points.join('')}</c:${kind}Cache></c:${kind}Ref>`;
  }
  const categories = reference(left, top + 1, bottom, 'str');
  const data = [];
  for (let c = left + 1; c <= right; c++) {
    const n = c - left - 1;
    data.push(`<c:ser><c:idx val="${n}"/><c:order val="${n}"/><c:tx>${reference(c, top, top, 'str')}</c:tx>
      <c:cat>${categories}</c:cat><c:val>${reference(c, top + 1, bottom, 'num')}</c:val></c:ser>`);
  }
  const title = chart.title ? `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${xml(chart.title)}</a:t></a:r></a:p></c:rich></c:tx></c:title>` : '';
  const mode = chart.type === 'bar' ? '<c:barDir val="col"/><c:grouping val="clustered"/>' : '<c:grouping val="standard"/>';
  return `<c:chartSpace xmlns:c="${ml}/chart" xmlns:a="${ml}/main"><c:chart>${title}<c:plotArea><c:layout/>
    <c:${chart.type}Chart>${mode}${data.join('')}<c:axId val="1"/><c:axId val="2"/></c:${chart.type}Chart>
    <c:catAx><c:axId val="1"/><c:scaling/><c:axPos val="b"/><c:crossAx val="2"/></c:catAx>
    <c:valAx><c:axId val="2"/><c:scaling/><c:axPos val="l"/><c:majorGridlines/><c:crossAx val="1"/></c:valAx>
    </c:plotArea><c:legend><c:legendPos val="b"/></c:legend></c:chart></c:chartSpace>`;
}

export async function attachCharts(buffer, charts) {
  if (!charts.length) return buffer;
  const zip = await checkPackage(buffer, '.xlsx');
  let types = await zip.file('[Content_Types].xml').async('string');
  for (const [ws, chart] of charts) {
    const id = ws.id;
    const path = 'xl/worksheets/sheet' + id + '.xml';
    const rels = 'xl/worksheets/_rels/sheet' + id + '.xml.rels';
    const sheet = await zip.file(path).async('string');
    if (zip.file(rels) || !sheet.endsWith('</worksheet>')) throw Error('Unexpected worksheet layout');
    zip.file(path, sheet.replace('</worksheet>', `<drawing xmlns:r="${rel}" r:id="rId1"/></worksheet>`));
    zip.file(rels, relationships('drawing', `drawings/drawing${id}.xml`));
    zip.file(`xl/drawings/_rels/drawing${id}.xml.rels`, relationships('chart', `charts/chart${id}.xml`));
    zip.file(`xl/charts/chart${id}.xml`, chartXml(ws, chart));
    const row = ws.rowCount + 1;
    zip.file(`xl/drawings/drawing${id}.xml`, `<xdr:wsDr xmlns:xdr="${ml}/spreadsheetDrawing" xmlns:a="${ml}/main">
      <xdr:oneCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>
      <xdr:ext cx="5364000" cy="3024000"/><xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="2" name="Chart"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>
      <xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="${ml}/chart">
      <c:chart xmlns:c="${ml}/chart" xmlns:r="${rel}" r:id="rId1"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:oneCellAnchor></xdr:wsDr>`);
    types = types.replace('</Types>', `<Override PartName="/xl/drawings/drawing${id}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>
      <Override PartName="/xl/charts/chart${id}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/></Types>`);
  }
  zip.file('[Content_Types].xml', types);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
