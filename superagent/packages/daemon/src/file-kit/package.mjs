// SPDX-License-Identifier: AGPL-3.0
import JSZip from 'jszip';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';

const main = { '.docx': 'word/document.xml', '.xlsx': 'xl/workbook.xml', '.pptx': 'ppt/presentation.xml' };
function parse(xml) {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw Error('Unsupported XML declarations');
  return new DOMParser({ onError: (_, message) => { throw Error(message); } }).parseFromString(xml, 'application/xml');
}
const nodes = (root, name) => Array.from(root.getElementsByTagNameNS('*', name));

export async function checkPackage(bytes, type) {
  const archive = await JSZip.loadAsync(bytes);
  const files = Object.values(archive.files).filter(f => !f.dir);
  if (!archive.file(main[type]) || files.length > 4096 ||
      files.reduce((n, f) => n + f._data.uncompressedSize, 0) > 96 * 1024 ** 2)
    throw Error('Unsupported or oversized Office package');
  for (const f of files) {
    if (type === '.pptx' && /^ppt\/embeddings\/[^/]+\.xlsx$/i.test(f.name)) {
      await checkPackage(await f.async('nodebuffer'), '.xlsx');
      continue;
    }
    if (f.name !== f.unsafeOriginalName || /(?:^|\/)(?:vbaProject|activeX|embeddings|externalLinks|connections)(?:\/|\.)/i.test(f.name))
      throw Error('Unsupported active or embedded Office content');
    if (!/\.(?:xml|rels)$/i.test(f.name)) continue;
    const xml = await f.async('string');
    if (/<!(?:DOCTYPE|ENTITY)|macroEnabled|INCLUDE(?:PICTURE|TEXT)\s|DDEAUTO\s/i.test(xml))
      throw Error('Unsupported active Office content');
    if (/\.rels$/i.test(f.name)) {
      for (const rel of nodes(parse(xml), 'Relationship')) {
        if (/external/i.test(rel.getAttribute('TargetMode')) ||
            /^(?:\w+:|[/\\]{2})/.test(rel.getAttribute('Target').trim()))
          throw Error('External Office relationship');
      }
    }
    if (f.name === main[type] || /^(?:xl|ppt)\/(?:charts|drawings|slides|worksheets)\/[^/]+\.xml$/i.test(f.name)) parse(xml);
  }
  return archive;
}

// Replace literal markers even when Office splits them across text runs.
// Keep other runs, formatting, headers, tables and package parts in place.
export async function substitute(bytes, type, fields) {
  if (!fields || Array.isArray(fields) || typeof fields !== 'object' ||
      !Object.keys(fields).length || Object.keys(fields).some(k => !/^[\p{L}\p{N}_.-]{1,80}$/u.test(k) ||
        typeof fields[k] !== 'string' || fields[k].length > 32000 || /[\x00-\x1f]/.test(fields[k])))
    throw Error('Expected named single-line replacement strings');
  const zip = await checkPackage(bytes, type);
  const used = new Set();
  let count = 0;
  const allowed = type === '.docx' ? /^word\/(?:document|header\d+|footer\d+)\.xml$/ : /^ppt\/slides\/slide\d+\.xml$/;
  for (const file of zip.file(allowed)) {
    const doc = parse(await file.async('string'));
    const before = count;
    for (const p of nodes(doc, 'p')) {
      const runs = nodes(p, 't');
      let text = '';
      const spans = runs.map(t => {
        const start = text.length;
        text += t.textContent;
        return { t, start, end: text.length };
      });
      const matches = [...text.matchAll(/\{\{([\p{L}\p{N}_.-]+)\}\}/gu)];
      for (const match of matches.reverse()) {
        const key = match[1];
        if (!Object.hasOwn(fields, key)) continue;
        const from = match.index, to = from + match[0].length;
        for (const { t, start, end } of spans) {
          if (end <= from || start >= to) continue;
          t.textContent = t.textContent.slice(0, Math.max(0, from - start)) +
            (start <= from ? fields[key] : '') + t.textContent.slice(to - start);
          if (type === '.docx') t.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:space', 'preserve');
        }
        count++;
        used.add(key);
      }
    }
    if (count !== before) zip.file(file.name, new XMLSerializer().serializeToString(doc));
  }
  if (used.size !== Object.keys(fields).length) throw Error('Template field not found');
  return { bytes: await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }), count };
}
