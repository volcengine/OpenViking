// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

// Stands in for OpenViking's seal route, which not every server has:
// localSeal(post) is a `post` that answers SEAL_PATH here and passes the rest
// on. Secrets are recognized with OpenViking's own rules (shared/*.json), as
// crates/ragfs/src/privacy_extractor.rs does, and kept in the user's Privacy.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { MAX_TEXTS, MIN_LENGTH, RESOLVE_PATH, SEAL_PATH, SealError } from './shared/seal-core.mjs';

const CONFIGS = '/api/v1/privacy-configs';
const MAX_VALUE_BYTES = 64 * 1024;
const PARALLEL = 16;
const TOKEN_CHAR = /[A-Za-z0-9_-]/;
const EXAMPLE = /EXAMPLE|your_|<|\$\{/;

// A reference this module made: the rule and a hash of the value name it, so
// one secret has one entry on every machine.
export const LOCAL_REFERENCE = /\{\{ov_privacy:[^\s:{}]+:viking:\/\/~\/privacy\/credential\/[\w.-]+-[0-9a-f]{12}#\/values\/token\}\}/g;

// A rule's Rust regex as a JavaScript one. `(?i)`, which holds to the end of
// its group, is spelled out: Node 22 has no inline flags. A rule that opens with
// a run of any length starts only where the run does: JavaScript would try
// again from each of its characters, which is quadratic.
function toRegExp(pattern) {
  const source = pattern.replace(/^(\[[\w-]+\])\{\d+,\}/, '(?<!$1)$&').replaceAll('(?P<', '(?<').replaceAll('[:alnum:]', 'A-Za-z0-9');
  const outer = [];
  let anyCase = false;
  const both = (text) => text.toLowerCase() + text.toUpperCase();
  return new RegExp(source.replace(/\(\?i\)|\(\?(?:i?:|<\w+>)|\\.|\[(?:\\.|[^\]\\])*\]|[^]/g, (part) => {
    if (part === '(?i)') { anyCase = true; return ''; }
    if (part[0] === '(') { outer.push(anyCase); anyCase ||= part === '(?i:'; return part.replace('?i:', '?:'); }
    if (part === ')') { anyCase = outer.pop(); return part; }
    if (!anyCase || part[0] === '\\') return part;
    if (part[0] === '[') return part.replace(/\\.|[a-z]-[a-z]|[a-z]/gi, (item) => (item[0] === '\\' ? item : both(item)));
    return /[a-z]/i.test(part) ? `[${both(part)}]` : part;
  }), 'g');
}

let loaded;
function rules() {
  if (loaded) return loaded;
  const own = JSON.parse(fs.readFileSync(new URL('./shared/privacy_extractor_rules.json', import.meta.url), 'utf8'));
  const imported = JSON.parse(fs.readFileSync(new URL('./shared/privacy_extractor_rules_betterleaks.json', import.meta.url), 'utf8'));
  loaded = {
    reference: toRegExp(own.reference_pattern),
    detectors: [...own.detectors, ...imported.detectors].map((rule) => ({ id: rule.id, pattern: toRegExp(rule.pattern), rejectRepeated: rule.reject_repeated })),
  };
  return loaded;
}

// The secrets in `text`: `[{ start, end, value, rule }]`, in order and apart.
export function findSecrets(text) {
  const { reference, detectors } = rules();
  const references = [...text.matchAll(reference)].map(({ 0: { length }, index }) => [index, index + length]);
  const hits = [];
  detectors.forEach(({ id, pattern, rejectRepeated }, order) => {
    for (const { 0: value, index: start, groups } of text.matchAll(pattern)) {
      const end = start + value.length;
      // Part of a longer token, or of a reference.
      if (TOKEN_CHAR.test(text[start - 1] ?? '') || TOKEN_CHAR.test(text[end] ?? '')) continue;
      if (references.some(([from, to]) => from < end && start < to)) continue;
      if (EXAMPLE.test(value) || (rejectRepeated && /([^])\1{5}/u.test(value)) || groups?.begin_label !== groups?.end_label) continue;
      hits.push({ start, end, value, rule: id, order });
    }
  });
  hits.sort((left, right) => left.start - right.start || right.end - left.end || left.order - right.order);
  let consumed = 0;
  return hits.filter(({ start, end }) => start >= consumed && (consumed = end));
}

// `text` without its secrets, for when they could not be stored.
export function cutSecrets(text) {
  let out = '';
  let cursor = 0;
  for (const { start, end } of findSecrets(text)) {
    out += `${text.slice(cursor, start)}[secret removed: OpenViking could not store it, so it has to be sent again later]`;
    cursor = end;
  }
  return out + text.slice(cursor);
}

// The reference of a stored secret. One that is not stored is stored when
// `enroll`, else null.
async function referenceOf(post, { value, rule, enroll }) {
  const name = `${findSecrets(value)[0]?.rule ?? rule}-${createHash('sha256').update(value).digest('hex').slice(0, 12)}`;
  const lookUp = async () => {
    const { status, json } = await post(RESOLVE_PATH, { selector: `viking://~/privacy/credential/${name}#/values/token` });
    if (status === 404 && json?.error) return null;
    if (status !== 200 || json?.result?.value !== value) throw new SealError(`could not look up a secret: HTTP ${status}`, { status });
    return json.result.reference;
  };
  const stored = await lookUp();
  if (stored || !enroll) return stored;
  const { status } = await post(`${CONFIGS}/credential/${name}`, { values: { token: value }, change_reason: 'Automatic enrollment', labels: { 'ov.rule': rule } });
  if (status !== 200) throw new SealError(`could not store a secret: HTTP ${status}`, { status });
  return lookUp();
}

export function localSeal(post) {
  return async (path, body) => {
    if (path !== SEAL_PATH) return post(path, body);
    const found = body.texts.map(({ text, enroll }) => findSecrets(text)
      .filter(({ value }) => value.length >= MIN_LENGTH && Buffer.byteLength(value) <= MAX_VALUE_BYTES)
      .map((hit) => ({ ...hit, enroll })));
    // One entry for each value, stored when any text asks for it.
    const secrets = new Map();
    for (const hit of found.flat()) secrets.set(hit.value, { ...hit, enroll: hit.enroll || secrets.get(hit.value)?.enroll });
    if (secrets.size > MAX_TEXTS) throw new SealError('too many secrets in one call');
    const references = new Map();
    const waiting = [...secrets.values()];
    while (waiting.length) {
      await Promise.all(waiting.splice(0, PARALLEL).map(async (secret) => references.set(secret.value, await referenceOf(post, secret))));
    }
    const texts = found.map((hits, index) => {
      // seal-core counts in code points.
      let cursor = 0;
      let count = 0;
      const pointAt = (offset) => { for (const _ of body.texts[index].text.slice(cursor, offset)) count += 1; cursor = offset; return count; };
      const replaced = hits.filter(({ value }) => references.get(value))
        .map(({ start, end, value }) => ({ start: pointAt(start), end: pointAt(end), reference: references.get(value) }));
      return replaced.length ? { replaced } : null;
    });
    return { status: 200, json: { status: 'ok', result: { texts } } };
  };
}
