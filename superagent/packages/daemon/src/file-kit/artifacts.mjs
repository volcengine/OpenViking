// SPDX-License-Identifier: AGPL-3.0
// A worker-side command. No access to the daemon's connectors or task APIs.
import { inspectLisp, chartPage, color, escape as html, presentation, table } from './components.mjs';
import { formatSheet, attachCharts } from './spreadsheet.mjs';
import { checkPackage, substitute } from './package.mjs';
import { ext, fresh, read, write, scope, transaction } from './workspace.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { imageSize } from 'image-size';

const require = createRequire(import.meta.url);
const help = `Run with a UTF-8 JSON file in the work directory. Outputs are new files only.
{"out":"a.xlsx","rows":[["Qty","Cost"],[2,{"formula":"A2*5"}]],"preview":"sheet.png"}
{"out":"data.xlsx","rows":[["Period","Value"],["Q1",5],["Q2",7]],"chart":{"type":"line","ref":"A1:B3"},"styles":[{"ref":"B2:B3","format":"0.00","bold":true}],"conditional":[{"ref":"B2:B3","operator":"greaterThan","values":[6],"fill":"FFE5AA"}],"validation":[{"ref":"B2:B3","type":"whole","operator":"between","values":[0,10]}]}
Word block {"math":["y=",{"fraction":["a","b"]},{"power":["x","2"]}]} creates native math. Slide element {"shape":"roundRect","fill":"23765D","x":1,"y":2,"w":4,"h":1}.
Inspect input XLSX with sampleRows:10. To edit a copy use patches:[{sheet:"Sheet1",cells:{"D1":"Label","D2":"Text"}}]. Add new sheets:[{name,rows,widths}]. Set recalc:true with a new out to recalculate supported formulas, including exact COUNTIF over bounded ranges.
{"out":"a.docx","blocks":[{"heading":"Title"},"Text",{"rows":[["A","B"]]},{"pageBreak":true},{"image":"photo.png","width":240,"height":160}]}
{"input":"a.docx","out":"view.pdf","preview":"view.png"} Word preview is approximate.
{"input":"a.html","out":"print.pdf","preview":"page.png","checks":[{"fill":"#a","value":"1"},{"click":"button"},{"selector":"#result","text":"2"}]}
HTML is static unless checks are supplied. Only test your own trusted scripts. External requests are blocked.
{"input":"a.pdf","page":1,"preview":"page.png","out":"text.txt"} extracts text for all pages.
{"input":"a.svg","out":"image.png","width":900} PNG or SVG to PNG. Omit out to inspect.
Use columns, items, blanks instead of rows on a sheet or a document table. No predefined columns.
{"out":"notes.docx","sections":[{"header":"Review","blocks":[{"heading":"Summary"},{"bullets":["One","Two"]}]}]}
{"input":"original.docx","replace":{"title":"New title"},"out":"copy.docx"} replaces {{title}} in DOCX or PPTX.
{"out":"slides.pptx","slides":[{"title":"Hello","elements":[{"text":"Welcome","x":1,"y":2,"w":10,"h":1}]}]}
{"out":"view.html","chart":{"type":"bar","labels":["Q1","Q2"],"series":[{"name":"Visitors","values":[2,4]}]}}
{"inputs":["a.pdf","b.pdf"],"out":"merged.pdf"} combines static PDF pages.
PNG and JPEG can be cropped via crop:{x,y,width,height} then scaled to width. JPEG quality 1-100.
Local .lsp input only reports balanced forms and command names. No execution.\n{"batch":[...jobs]} uses one browser with fresh offline contexts. HTML checks may use selector and waitText.
Run --prepare-browser with permission to download the managed renderer. Rendering works offline after preparation.`;
const size = n => {
  if (!Number.isInteger(n) || n < 1 || n > 8192) throw Error('Size must be 1–8192 pixels');
  return n;
};

async function browserJob(fn, prepare = false) {
  const dir = path.dirname(require.resolve('playwright-core/package.json'));
  const shell = JSON.parse(fs.readFileSync(path.join(dir, 'browsers.json'))).browsers.find(b => b.name === 'chromium-headless-shell');
  const { chromium } = await import('playwright-core');
  if (prepare) {
    const env = { ...process.env, PLAYWRIGHT_SKIP_BROWSER_GC: '1' };
    for (const key of Object.keys(env)) if (/^PLAYWRIGHT_.*DOWNLOAD_HOST$/i.test(key)) delete env[key];
    execFileSync(process.execPath, [path.join(dir, 'cli.js'), 'install', 'chromium', '--only-shell'],
      { env, timeout: 240000, stdio: ['ignore', 'ignore', 'inherit'] });
  }
  const batch = scope();
  const browser = batch?.browser ?? await chromium.launch({ headless: true, chromiumSandbox: true });
  try {
    if (browser.version() !== shell.browserVersion) throw Error('Unexpected Chromium version');
    if (batch) batch.browser = browser;
    const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false, offline: true, permissions: [] });
    await context.route(/.*/, route => route.abort());
    await context.routeWebSocket('**/*', socket => socket.close());
    const page = await context.newPage();
    context.on('page', other => { if (other !== page) void other.close().catch(() => {}); });
    page.setDefaultTimeout(8000);
    try { return await fn(page, browser.version()); } finally { await context.close(); }
  } finally { if (!batch) await browser.close(); }
}

async function view(job, source, doc) {
  return browserJob(async page => {
    const errors = [];
    if (job.checks && (!Array.isArray(job.checks) || job.checks.length > 50 || doc))
      throw Error('Expected up to 50 checks on trusted HTML');
    page.on('pageerror', e => errors.push(e.message));
    const csp = `default-src 'none'; img-src data: blob:; font-src data: blob:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; script-src ${job.checks?.length && !doc ? "'unsafe-inline'" : "'none'"}`;
    await page.setContent(`<meta http-equiv="Content-Security-Policy" content="${csp}">` + source);
    if (doc) {
      await page.addStyleTag({ content: '@media print { @page { size: A4; margin: 0 } body { margin: 0 } .docx-wrapper { padding: 0!important; display: block!important } section.docx { box-shadow:none!important; margin:0!important; min-height:296mm!important; break-after:page } section.docx:last-child { break-after:auto } }' });
      await page.evaluate(fs.readFileSync(require.resolve('jszip/dist/jszip.min.js'), 'utf8'));
      await page.evaluate(fs.readFileSync(require.resolve('docx-preview'), 'utf8'));
      await page.evaluate(async b64 => window.docx.renderAsync(Uint8Array.from(atob(b64), c => c.charCodeAt(0)), document.body, null,
        { renderAltChunks: false, useBase64URL: true, breakPages: true }), Buffer.from(doc).toString('base64'));
    }
    for (const test of job.checks ?? []) {
      const element = page.locator(test.fill ?? test.click ?? test.selector);
      if (test.fill) await element.fill(String(test.value));
      else if (test.click) await element.click();
      else if (test.waitText != null) await page.waitForFunction(([sel, text]) =>
        document.querySelector(sel)?.innerText === text, [test.selector, test.waitText]);
      else if (await element.innerText() !== test.text) throw Error('HTML check failed: ' + test.selector);
    }
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all([...document.images].map(img => img.decode()));
      if (document.documentElement.scrollWidth * document.documentElement.scrollHeight > 24000000)
        throw Error('Preview too large');
    });
    if (errors.length) throw Error(errors[0]);
    if (job.preview) write(job.preview, await page.screenshot({ fullPage: true }));
    if (ext(job.out) === '.pdf') write(job.out, await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true }));
    return { checks: job.checks?.length ?? 0, ...await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth > innerWidth, images: document.images.length,
      sections: document.querySelectorAll('section.docx').length, characters: document.body.innerText.length,
    })) };
  });
}

async function workbook(job) {
  const { default: Excel } = await import('exceljs');
  const book = new Excel.Workbook();
  const charts = [];
  let chartCount = 0;
  if (job.input) {
    const bytes = read(job.input);
    const parts = await checkPackage(bytes, '.xlsx');
    chartCount = parts.file(/^xl\/charts\/[^/]+\.xml$/i).length;
    if (job.out && (parts.file(/^xl\/(?:drawings|charts|chartsheets|pivotTables|slicers|media)\//i).length ||
        /drawingml\.chart|spreadsheetml\.chartsheet/i.test(await parts.file('[Content_Types].xml').async('string'))))
      throw Error('Unsupported rich workbook edit. Inspect only to preserve charts and drawings');
    await book.xlsx.load(bytes);
  }
  if (!job.out && (job.patches || job.sheets || job.recalc)) throw Error('Editing needs a new output');
  if (job.sheets && (!Array.isArray(job.sheets) || !job.sheets.length || job.rows || job.columns)) throw Error('Use nonempty sheets or rows');
  if (job.input && (job.columns || job.rows || job.items)) throw Error('Use patches or sheets with input');
  const valueFor = value => {
    if (value == null || ['string', 'number', 'boolean'].includes(typeof value)) return value;
    if (typeof value.formula !== 'string' || !value.formula.length) throw Error('Invalid cell');
    return { formula: value.formula };
  };
  for (const patch of job.patches ?? []) {
    const target = book.getWorksheet(patch.sheet);
    if (!target || !patch.cells || Array.isArray(patch.cells)) throw Error('Missing sheet or target cells');
    for (const [address, value] of Object.entries(patch.cells)) {
      if (!/^[A-Z]{1,3}[1-9][0-9]{0,6}$/.test(address)) throw Error('Invalid cell address');
      target.getCell(address).value = valueFor(value);
    }
  }
  for (const sheet of job.sheets ?? (job.input ? [] : [job])) {
    const ws = book.addWorksheet(sheet.name ?? 'Sheet1', { views: [{ state: 'frozen', ySplit: 1 }] });
    const rows = sheet.columns ? table(sheet) : sheet.rows;
    if (!Array.isArray(rows) || !rows.length || rows.some(row => !Array.isArray(row) || !row.length))
      throw Error('Missing spreadsheet rows');
    for (const values of rows) {
      const row = ws.addRow(values.map(valueFor));
      row.height = 24;
      row.eachCell(cell => {
        cell.alignment = { vertical: 'middle', wrapText: true };
        if (row.number === 1) {
          cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF' + color(sheet.accent ?? job.accent) } };
        }
      });
    }
    ws.columns.forEach((col, i) => {
      col.width = sheet.widths?.[i] ?? 21;
      if (!Number.isFinite(col.width) || col.width <= 0 || col.width > 255) throw Error('Invalid column width');
      if (sheet.formats?.[i]) col.numFmt = String(sheet.formats[i]);
    });
    formatSheet(ws, sheet);
    if (sheet.chart) {
      if (job.input) throw Error('Charts require a new workbook');
      charts.push([ws, sheet.chart]);
    }
    if (sheet.filter) ws.autoFilter = { from: 'A1', to: ws.getCell(1, ws.columnCount).address };
    for (const rule of sheet.choices ?? []) {
      if (!Number.isInteger(rule.column) || rule.column < 1 || rule.column > ws.columnCount || !Array.isArray(rule.values) ||
          !rule.values.length || rule.values.some(x => typeof x !== 'string' || !x || /[",\r\n]/.test(x)) ||
          rule.values.join(',').length > 253) throw Error('Invalid list choices');
      for (let i = 2; i <= ws.rowCount; i++) ws.getCell(i, rule.column).dataValidation = {
        type: 'list', allowBlank: true, showErrorMessage: true, formulae: ['"' + rule.values.join(',') + '"'],
      };
    }
  }
  const formulas = [];
  const sheets = Object.create(null);
  for (const ws of book.worksheets) {
    const cells = sheets[ws.name] = Object.create(null);
    ws.eachRow(r => r.eachCell(c => {
      if (c.formula) {
        if (/[|\[\]]|\b(?:WEBSERVICE|HYPERLINK|RTD|IMAGE|DDE|CALL|REGISTER|FILTERXML)\s*\(/i.test(c.formula))
          throw Error('External or active formula');
        formulas.push([c, ws.name]);
        cells[c.address] = { f: c.formula, v: c.result };
      } else cells[c.address] = { v: c.value, t: typeof c.value === 'number' ? 'n' : 's' };
    }));
    cells['!ref'] = ws.dimensions.range;
  }
  if (formulas.length && (!job.input || job.recalc || job.patches || job.sheets)) {
    const calculate = require('xlsx-calc');
    calculate.set_fx('COUNTIF', (range, criterion) => {
      if (!Array.isArray(range) || !['string', 'number'].includes(typeof criterion) ||
          /^(?:[<>=]|$)|[*?~]/.test(String(criterion))) throw Error('COUNTIF needs an exact, nonempty value');
      const key = String(criterion).toLowerCase();
      return range.flat().filter(value => value != null && String(value).toLowerCase() === key).length;
    });
    calculate({ Sheets: sheets, SheetNames: Object.keys(sheets) });
    for (const [cell, name] of formulas) {
      const { t, v } = sheets[name][cell.address];
      if (t === 'e' || v == null || v instanceof Error || (typeof v === 'number' && !Number.isFinite(v))) throw Error('Formula error: ' + cell.address);
      cell.value = { formula: cell.formula, result: v };
    }
  }
  if (job.out) {
    book.calcProperties.fullCalcOnLoad = true;
    const buffer = await attachCharts(await book.xlsx.writeBuffer(), charts);
    const parts = await checkPackage(buffer, '.xlsx');
    chartCount = parts.file(/^xl\/charts\/[^/]+\.xml$/i).length;
    if (chartCount !== charts.length) throw Error('Chart readback failed');
    const check = new Excel.Workbook();
    await check.xlsx.load(buffer);
    for (const sheet of book.worksheets) {
      const reopened = check.getWorksheet(sheet.name);
      if (!reopened) throw Error('Missing worksheet');
      sheet.eachRow(r => r.eachCell(c => {
        if (!c.formula && c.text !== reopened.getCell(c.address).text) throw Error('Value readback failed');
      }));
    }
    for (const [cell, name] of formulas) {
      const copy = check.getWorksheet(name).getCell(cell.address);
      if (copy.formula !== cell.formula || String(copy.result) !== String(cell.result)) throw Error('Formula round trip failed');
    }
    write(job.out, buffer);
  }
  if (job.preview) {
    const parts = ['<style>table{border-collapse:collapse;font:16px sans-serif}td{border:1px solid #cedce2;padding:8px}tr:first-child{background:#17465e;color:white}</style>'];
    for (const sheet of book.worksheets) {
      parts.push('<h3>' + html(sheet.name) + '</h3><table>');
      for (let i = 1; i <= Math.min(sheet.rowCount, 80); i++) {
        const row = sheet.getRow(i);
        parts.push('<tr>' + Array.from({ length: Math.min(sheet.columnCount, 24) }, (_, j) => '<td>' + html(row.getCell(j + 1).text) + '</td>').join('') + '</tr>');
      }
      parts.push('</table>');
    }
    await view({ preview: job.preview }, parts.join(''));
  }
  const rows = job.sampleRows == null ? undefined : book.worksheets.map(sheet =>
    Array.from({ length: Math.min(size(job.sampleRows), 100, sheet.rowCount) }, (_, i) =>
      Array.from({ length: Math.min(sheet.columnCount, 40) }, (_, j) => sheet.getRow(i + 1).getCell(j + 1).text)));
  return { rows, charts: chartCount, sheets: book.worksheets.map(s => [s.name, s.rowCount, s.columnCount]), formulas: formulas.length,
    samples: formulas.slice(0, 12).map(([c, name]) => [name, c.address, c.formula, c.result]) };
}

async function office(job, type) {
  let result;
  if (job.input && (job.blocks || job.sections || job.slides)) throw Error('Do not mix supplied layouts with creation');
  if (job.input) result = await substitute(read(job.input), type, job.replace);
  else if (type === '.pptx') result = { bytes: await presentation(job), slides: job.slides.length };
  else result = await (await import('./document.mjs')).documentBytes(job);
  const { bytes, ...stats } = result;
  const archive = await checkPackage(bytes, type);
  if (type === '.pptx' && stats.slides && archive.file(/^ppt\/slides\/slide\d+\.xml$/).length !== stats.slides)
    throw Error('Slide readback failed');
  write(job.out, bytes);
  return { ...stats, ...(job.preview ? await view(job, '', bytes) : {}) };
}

async function merge(job) {
  const { PDFDocument, PDFName, PDFDict } = await import('pdf-lib');
  if (!Array.isArray(job.inputs) || !job.inputs.length || job.inputs.length > 24) throw Error('Expected PDF files');
  const merged = await PDFDocument.create();
  let count = 0;
  for (const file of job.inputs) {
    if (ext(file) !== '.pdf') throw Error('Expected PDF input');
    const doc = await PDFDocument.load(read(file));
    if (doc.catalog.has(PDFName.of('AcroForm'))) throw Error('Static PDFs only');
    for (const [, obj] of doc.context.enumerateIndirectObjects()) {
      if (obj instanceof PDFDict && ['OpenAction', 'AA', 'JS', 'EmbeddedFiles'].some(k => obj.has(PDFName.of(k))))
        throw Error('Unsupported active PDF');
    }
    const pages = await merged.copyPages(doc, doc.getPageIndices());
    for (const page of pages) {
      page.node.delete(PDFName.of('Annots'));
      merged.addPage(page);
      count++;
    }
  }
  const bytes = await merged.save();
  if (!count || (await PDFDocument.load(bytes)).getPageCount() !== count) throw Error('PDF readback failed');
  write(job.out, bytes);
  return { pages: count };
}

async function pdf(job) {
  const input = read(job.input);
  return browserJob(async page => {
    const packageDir = path.dirname(require.resolve('pdfjs-dist'));
    const code = name => fs.readFileSync(path.join(packageDir, name), 'utf8');
    const result = await page.evaluate(async ({ data, lib, worker, number }) => {
      const url = text => URL.createObjectURL(new Blob([text], { type: 'text/javascript' }));
      const pdfjs = await import(url(lib));
      pdfjs.GlobalWorkerOptions.workerSrc = url(worker);
      const doc = await pdfjs.getDocument({ data: Uint8Array.from(atob(data), c => c.charCodeAt(0)), isEvalSupported: false }).promise;
      if (!Number.isInteger(number) || number < 1 || number > doc.numPages) throw Error('Invalid page');
      const texts = [];
      let png;
      for (let i = 1; i <= doc.numPages; i++) {
        const p = await doc.getPage(i);
        texts.push((await p.getTextContent()).items.map(t => t.str ?? '').join(' '));
        if (i === number) {
          const viewport = p.getViewport({ scale: 1.25 });
          if (viewport.width * viewport.height > 24000000) throw Error('PDF page too large');
          const canvas = document.createElement('canvas');
          canvas.width = viewport.width;
          canvas.height = viewport.height;
          await p.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
          png = canvas.toDataURL().split(',')[1];
        }
        p.cleanup();
      }
      return { texts, png };
    }, { data: input.toString('base64'), lib: code('pdf.min.mjs'), worker: code('pdf.worker.min.mjs'), number: job.page ?? 1 });
    if (job.preview) write(job.preview, Buffer.from(result.png, 'base64'));
    const text = result.texts.join('\n\f\n');
    if (job.out) write(job.out, text);
    return { pages: result.texts.length, characters: text.length, emptyPages: result.texts.flatMap((v, i) => v.trim() ? [] : [i + 1]) };
  });
}

let wasm;
async function image(job) {
  const data = read(job.input);
  const info = imageSize(data);
  const { x = 0, y = 0, width: sw = info.width, height: sh = info.height } = job.crop ?? {};
  const width = size(job.width ?? sw);
  const height = size(Math.max(1, Math.round(width * sh / sw)));
  if (![x, y, sw, sh].every(Number.isInteger) || x < 0 || y < 0 || sw < 1 || sh < 1 ||
      x + sw > info.width || y + sh > info.height || width * height > 24000000 ||
      info.width * info.height > 24000000) throw Error('Invalid image bounds');
  const { PNG } = require('pngjs');
  const jpeg = require('jpeg-js');
  let source;
  if (info.type === 'svg') {
    if (job.crop || /<!DOCTYPE|<!ENTITY|(?:href|src)\s*=|url\s*\(|@import/i.test(data.toString()))
      throw Error('Use a standalone SVG without resource references');
    const { initWasm, Resvg } = await import('@resvg/resvg-wasm');
    await (wasm ??= initWasm(fs.readFileSync(require.resolve('@resvg/resvg-wasm/index_bg.wasm'))));
    source = PNG.sync.read(Buffer.from(new Resvg(data, { fitTo: { mode: 'width', value: width } }).render().asPng()));
  } else {
    source = info.type === 'png' ? PNG.sync.read(data) : jpeg.decode(data, { maxResolutionInMP: 24 });
  }
  const target = new PNG({ width, height });
  const svg = info.type === 'svg';
  for (let j = 0; j < height; j++) for (let i = 0; i < width; i++) {
    const index = (y + Math.floor(j * (svg ? source.height : sh) / height)) * source.width +
      x + Math.floor(i * (svg ? source.width : sw) / width);
    target.data.writeUInt32BE(source.data.readUInt32BE(4 * index), 4 * (j * width + i));
  }
  if (job.out) {
    const quality = job.quality ?? 85;
    if (!Number.isInteger(quality) || quality < 1 || quality > 100) throw Error('Invalid JPEG quality');
    if (ext(job.out) !== '.png') {
      // Flatten transparent areas on white before converting to JPEG.
      for (let i = 0; i < target.data.length; i += 4) {
        const alpha = target.data[i + 3] / 255;
        for (let j = i; j < i + 3; j++) target.data[j] = Math.round(target.data[j] * alpha + 255 * (1 - alpha));
      }
    }
    const bytes = ext(job.out) === '.png' ? PNG.sync.write(target) : jpeg.encode(target, quality).data;
    const check = imageSize(bytes);
    if (check.width !== width || check.height !== height) throw Error('Image readback failed');
    write(job.out, bytes);
  }
  return { input: info, width, height };
}

async function execute(job) {
  if (!job || typeof job !== 'object' || job.batch || 'template' in job) throw Error('Invalid job. Use input for a supplied file');
  const input = ext(job.input), output = ext(job.out);
  if ((job.input != null && !input) || (job.out != null && !output)) throw Error('Expected file extension');
  if (job.out) fresh(job.out);
  if (job.checks && input !== '.html') throw Error('Checks require HTML input');
  if (job.preview) {
    if (ext(job.preview) !== '.png' || !['.xlsx', '.docx', '.html', '.pdf'].includes(input || output) || job.inputs)
      throw Error('Unsupported preview');
    fresh(job.preview);
  }
  if (input === '.lsp' && !output && !job.preview) return inspectLisp(read(job.input).toString('utf8'));
  if (job.inputs && !input && output === '.pdf') return merge(job);
  if (job.inputs) throw Error('Expected PDF merge');
  if (job.replace && (!input || input !== output || !['.docx', '.pptx'].includes(input)))
    throw Error('Use replace on matching DOCX or PPTX files');
  if (job.chart && (input || job.sheets || !['.html', '.xlsx'].includes(output))) throw Error('Expected chart in HTML or on a new worksheet');
  if (job.chart && !input && output === '.html') {
    const source = chartPage(job.chart);
    write(job.out, source);
    return { series: job.chart.series.length, ...(job.preview ? await view(job, source) : {}) };
  }
  if ((!input && output === '.xlsx') || (input === '.xlsx' && (!output || output === '.xlsx'))) return workbook(job);
  if (['.docx', '.pptx'].includes(output) && (!input || input === output)) return office(job, output);
  if (input === '.docx' && (!output || output === '.pdf')) {
    const bytes = read(job.input);
    await checkPackage(bytes, input);
    return view(job, '', bytes);
  }
  if (input === '.html' && (!output || output === '.pdf')) return view(job, read(job.input).toString('utf8'));
  if (input === '.pdf' && (!output || output === '.txt')) return pdf(job);
  if (['.svg', '.png', '.jpg', '.jpeg'].includes(input) && ['', '.png', '.jpg', '.jpeg'].includes(output)) return image(job);
  throw Error('Unsupported format pair');
}

export function run(job) {
  return transaction(async () => {
    if (!job?.batch) return execute(job);
    if (Object.keys(job).length !== 1 || !Array.isArray(job.batch) || !job.batch.length || job.batch.length > 24)
      throw Error('Invalid batch');
    const results = [];
    for (const part of job.batch) results.push(await execute(part));
    return results;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const arg = process.argv[2];
    if (!arg || arg === '--help') console.log(help);
    else console.log(JSON.stringify(arg === '--prepare-browser'
      ? await browserJob((_, version) => ({ version }), true) : await run(JSON.parse(read(arg).toString('utf8').replace(/^\uFEFF/, '')))));
  } catch (e) {
    console.error(String(e.message).slice(0, 500));
    process.exitCode = 1;
  }
}
