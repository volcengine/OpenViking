// SPDX-License-Identifier: AGPL-3.0
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import { artifactCommand, artifactHint } from '../src/file-kit/artifact-command.mjs';

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa file test '));
  t.after(() => fs.promises.rm(cwd, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 }));
  const cli = fileURLToPath(new URL('../src/file-kit/artifacts.mjs', import.meta.url));
  const file = name => path.join(cwd, name);
  const put = (name, bytes) => fs.writeFileSync(file(name), bytes);
  const get = name => fs.readFileSync(file(name));
  const job = spec => {
    put('job.json', JSON.stringify(spec));
    return JSON.parse(execFileSync(process.execPath, [cli, 'job.json'], {
      cwd, timeout: 45000, stdio: ['ignore', 'pipe', 'pipe'],
    }));
  };
  return { file, get, put, job };
}

const chart = { type: 'bar', labels: ['Mon', 'Tue'], series: [
  { name: 'Bookings', values: [4, 6] }, { name: 'Cancellations', values: [-1, 0] },
] };

test('portable hint respects skills and is absent from ordinary conversations', () => {
  assert.equal(artifactHint('tell me a joke'), '');
  assert.match(artifactHint('做一份幻灯片'), /artifacts\.mjs/);
  assert.match(artifactHint('Make a .docx'), /skill instructions first/);
  const cli = fileURLToPath(new URL('../src/file-kit/artifacts.mjs', import.meta.url));
  const shell = process.platform === 'win32' ? 'powershell' : 'bash';
  assert.ok(artifactHint('Make a .docx').includes(artifactCommand(process.execPath, cli, shell) + ' --help'));
});

test('file commands quote both executable and CLI paths for the coding shell', () => {
  const node = "O'Brien & Co/node", cli = "阅读/$dir's tools/artifacts.mjs";
  assert.equal(artifactCommand(node, cli, 'powershell'), "& 'O''Brien & Co/node' '阅读/$dir''s tools/artifacts.mjs'");
  assert.equal(artifactCommand(node, cli, 'bash'), "'O'\\''Brien & Co/node' '阅读/$dir'\\''s tools/artifacts.mjs'");
});

test('configurable reading log, validation, formulas and copy-only patches', async t => {
  const { get, job } = fixture(t);
  const [created, changed, opened] = job({ batch: [
    { out: 'books.xlsx', name: 'Reads', columns: ['Title', 'Pages', 'Status', 'Double'],
      items: [['The River', 17, 'Read', { formula: 'B2*2' }]], blanks: 2, filter: true,
      choices: [{ column: 3, values: ['Read', 'New'] }], widths: [34, 14, 18, 14] },
    { input: 'books.xlsx', out: 'next.xlsx', patches: [{ sheet: 'Reads', cells: { B2: 25 } }],
      sheets: [{ name: 'Totals', rows: [['Read', { formula: 'COUNTIF(Reads!C2:C4,A1)' }]] }] },
    { input: 'next.xlsx', sampleRows: 3 },
  ] });
  assert.equal(created.samples[0][3], 34);
  assert.equal(changed.samples[0][3], 50);
  assert.equal(opened.samples[1][3], 1);
  assert.equal(opened.rows[0][0][2], 'Status');
  assert.equal(job({ input: 'books.xlsx' }).samples[0][3], 34);
  const zip = await JSZip.loadAsync(get('next.xlsx'));
  const xml = await zip.file('xl/worksheets/sheet1.xml').async('string');
  assert.match(xml, /dataValidation/);
  assert.match(xml, /autoFilter/);
});

test('supplied Word layout, repeated and split markers, native sections and table', async t => {
  const { job, get, file } = fixture(t);
  job({ out: 'base.docx', sections: [{ header: '{{name}}', blocks: [
    { heading: 'Reading club' }, { runs: [{ text: 'Hi {{na', bold: true }, { text: 'me}}!' }] },
    { math: ['v=', { fraction: [{ sqrt: { power: ['t', 2] } }, { sub: ['n', 1] }] }] },
    { bullets: ['Poetry', 'Fiction'] }, { columns: ['Book', 'Time'], widths: [70, 30], items: [['River', '15:30']] },
  ] }, { landscape: true, blocks: ['{{name}} and {{name}}'] }] });
  const original = get('base.docx');
  const result = job({ input: 'base.docx', replace: { name: 'Li & Yu' }, out: 'invite.docx' });
  assert.equal(result.count, 4);
  assert.deepEqual(original, get('base.docx'));
  const archive = await JSZip.loadAsync(get('invite.docx'));
  const xml = await archive.file('word/document.xml').async('string');
  assert.match(xml, /Hi Li &amp; Yu/);
  assert.match(xml, /w:landscape|orient="landscape"/);
  assert.match(xml, /w:tbl/);
  for (const tag of ['oMath', 'f', 'rad', 'sSup', 'sSub']) assert.ok(xml.includes('<m:' + tag + '>'), tag);
  assert.throws(() => job({ input: 'base.docx', replace: { missing: 'X' }, out: 'invalid.docx' }));
  assert.equal(fs.existsSync(file('invalid.docx')), false);
});

test('slides keep chart data editable and supplied placeholders replaceable', async t => {
  const { job, get } = fixture(t);
  job({ batch: [
    { out: 'talk.pptx', slides: [{ title: '{{topic}}', elements: [
      { shape: 'roundRect', fill: '1A93BB', x: .6, y: 1.2, w: .25, h: .5 },
      { text: 'Weekly attendance', x: 1, y: 1.2, w: 9, h: .5 },
      { chart, x: .8, y: 2, w: 10, h: 5 },
    ] }] },
    { input: 'talk.pptx', out: 'club.pptx', replace: { topic: 'Club' } },
  ] });
  const zip = await JSZip.loadAsync(get('club.pptx'));
  assert.match(await zip.file('ppt/slides/slide1.xml').async('string'), /Club/);
  assert.match(await zip.file('ppt/slides/slide1.xml').async('string'), /roundRect/);
  assert.match(await zip.file('ppt/charts/chart1.xml').async('string'), /Bookings/);
  assert.equal(zip.file(/^ppt\/embeddings\/.+xlsx$/).length, 1);
});

test('HTML charts escape labels, handle signed values and constant series, and refuse uneven inputs', t => {
  const { job, get } = fixture(t);
  job({ batch: [{ out: 'a.html', chart: { ...chart, title: '<b>Audience</b>' } },
    { out: 'b.html', chart: { ...chart, type: 'line', series: [{ name: 'Visits', values: [0, 0] }] } }] });
  assert.match(get('a.html').toString(), /&lt;b&gt;/);
  assert.doesNotMatch(get('b.html').toString(), /NaN|Infinity|<script/);
  assert.throws(() => job({ out: 'bad.html', chart: { ...chart, labels: ['x'] } }));
});

test('image chain reuses WASM and checks crop bounds', t => {
  const { job, put } = fixture(t);
  put('icon.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20"/></svg>');
  const results = job({ batch: [
    { input: 'icon.svg', out: 'a.png', width: 128 }, { input: 'icon.svg', out: 'b.png' },
    { input: 'a.png', out: 'c.jpg', crop: { x: 16, y: 8, width: 48, height: 48 }, width: 24 },
    { input: 'c.jpg', out: 'd.png' },
  ] });
  assert.equal(results[0].height, 64);
  assert.equal(results[3].height, 24);
  assert.throws(() => job({ input: 'a.png', crop: { x: 999 } }));
});

test('rejects nonlocal files, collisions, external references and invalid batches', async t => {
  const { job, file, put, get } = fixture(t);
  put('source.html', 'unchanged');
  fs.linkSync(file('source.html'), file('alias.html'));
  for (const input of ['../source.html', file('source.html'), 'alias.html', 'NUL.txt', 'a.html:stream'])
    assert.throws(() => job({ input }));
  assert.throws(() => job({ out: 'source.html', chart }));
  assert.equal(get('source.html').toString(), 'unchanged');
  assert.throws(() => job({ batch: [{ out: 'first.html', chart }, { out: 'first.html', chart }] }));
  assert.equal(fs.existsSync(file('first.html')), false);
  assert.throws(() => job({ columns: ['A'], items: [[1, 2]], out: 'bad.xlsx' }));
  assert.throws(() => job({ out: 'bad.xlsx', rows: [[{ formula: 'WEBSERVICE("https://example.org")' }]] }));
  assert.throws(() => job({ out: 'bad.xlsx', rows: [[{ formula: '1/0' }]] }));
  assert.throws(() => job({ out: 'bad.xlsx', template: 'unknown' }));
  put('bad.svg', '<svg width="10" height="10"><image href="file:///missing.png"/></svg>');
  assert.throws(() => job({ input: 'bad.svg', out: 'pic.png' }));
  job({ blocks: ['{{a}}'], out: 'valid.docx' });
  const zip = await JSZip.loadAsync(get('valid.docx'));
  zip.file('word/_rels/extra.rels', '<Relationships><Relationship TargetMode="External" Target="https://example.org"/></Relationships>');
  put('external.docx', await zip.generateAsync({ type: 'nodebuffer' }));
  assert.throws(() => job({ input: 'external.docx', out: 'unsafe.docx', replace: { a: 'x' } }));
});

test('offline rendering, isolated HTML, verification, merge and extraction', { skip: !process.env.OVSA_TEST_RENDERER }, t => {
  const { job, put, get, file } = fixture(t);
  put('remote.html', '<img src="https://example.invalid/asset.png">');
  assert.throws(() => job({ input: 'remote.html', preview: 'remote.png' }));
  assert.equal(fs.existsSync(file('remote.png')), false);
  put('test.html', '<button onclick="this.textContent=42">Run</button>');
  const rows = job({ batch: [
    { input: 'test.html', out: 'a.pdf', checks: [{ click: 'button' }, { selector: 'button', text: '42' }] },
    { input: 'test.html', out: 'b.pdf', preview: 'page.png' },
    { inputs: ['a.pdf', 'b.pdf'], out: 'book.pdf' },
    { input: 'book.pdf', out: 'book.txt', preview: 'second.png', page: 2 },
    { blocks: ['Session'], out: 'report.docx', preview: 'report.png' },
    { columns: ['Session'], blanks: 3, out: 'data.xlsx', preview: 'data.png' },
    { chart, out: 'stats.html', preview: 'stats.png' },
  ] });
  assert.equal(rows[3].pages, 2);
  assert.match(get('book.txt').toString(), /42[\s\S]*Run/);
  for (const n of ['page', 'second', 'report', 'data', 'stats']) assert.ok(fs.statSync(file(n + '.png')).size > 100);
});


test('native spreadsheet charts reference cells and rich workbook edits fail closed', async t => {
  const { job, get, file } = fixture(t);
  const sheet = { rows: [['Week', 'Members'], ['Jan', 9], ['Feb', 15]],
    validation: [{ ref: 'B2:B3', type: 'whole', operator: 'between', values: [0, 30] }],
    styles: [{ ref: 'B2:B3', bold: true, format: '0.00', align: 'right', fill: 'DDFFEE' }],
    conditional: [{ ref: 'B2:B3', operator: 'greaterThan', values: [10], fill: 'FFE5AA' }] };
  const result = job({ out: 'members.xlsx', sheets: [
    { ...sheet, name: "Club's A&B", chart: { type: 'line', ref: 'A1:B3', title: 'A & B' } },
    { ...sheet, name: 'Members', chart: { type: 'bar', ref: 'A1:B3' } },
  ] });
  assert.equal(result.charts, 2);
  const orig = get('members.xlsx');
  const zip = await JSZip.loadAsync(orig);
  const chartXml = await zip.file('xl/charts/chart1.xml').async('string');
  assert.ok(chartXml.includes("'Club''s A&amp;B'!$B$2:$B$3"));
  assert.match(chartXml, /<c:v>15<\/c:v>/);
  const ws = await zip.file('xl/worksheets/sheet1.xml').async('string');
  assert.match(ws, /<conditionalFormatting sqref="B2:B3"/);
  assert.match(ws, /type="whole"/);
  assert.match(await zip.file('xl/styles.xml').async('string'), /FFDDFFEE/);
  assert.equal(job({ input: 'members.xlsx' }).charts, 2);
  assert.throws(() => job({ input: 'members.xlsx', patches: [{ sheet: 'Members', cells: { B2: 20 } }],
    out: 'lose.xlsx' }), /preserve charts/);
  assert.equal(fs.existsSync(file('lose.xlsx')), false);
  assert.deepEqual(orig, get('members.xlsx'));
  assert.throws(() => job({ ...sheet, chart: { type: 'bar', ref: 'A1:C9' }, out: 'bad.xlsx' }));
});

test('static form check never invokes a command', t => {
  const { job, put } = fixture(t);
  put('input.lsp', '(defun c:hello () (print "ok"))');
  assert.deepEqual(job({ input: 'input.lsp' }), { staticOnly: true, commands: ['hello'] });
  put('broken.lsp', '(()');
  assert.throws(() => job({ input: 'broken.lsp' }));
});
