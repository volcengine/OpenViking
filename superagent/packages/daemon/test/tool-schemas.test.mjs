// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { TOOLS, toolDefinition, validateInput } from '../src/actions/tools.mjs';
import { BUILTIN_CONNECTORS, descriptionText } from '../src/actions/describe.mjs';

const { CONNECTOR_IDS } = createRequire(import.meta.url)('../src/connectors/catalog.mjs');

// Go's regexp limit: agy compiles every advertised pattern with it and refuses
// the whole toolbox, failing every turn, if one does not compile.
const RE2_MAX_REPEAT = 1000;

function schemaPatterns(schema, at, found = []) {
  if (!schema || typeof schema !== 'object') return found;
  if (typeof schema.pattern === 'string') found.push({ at, pattern: schema.pattern });
  for (const [name, property] of Object.entries(schema.properties ?? {})) schemaPatterns(property, `${at}.${name}`, found);
  if (schema.items) schemaPatterns(schema.items, `${at}[]`, found);
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    (schema[key] ?? []).forEach((branch, index) => schemaPatterns(branch, `${at}.${key}[${index}]`, found));
  }
  return found;
}

function re2Problem(pattern) {
  if (/\\u/.test(pattern)) return 'a \\u escape';
  if (/\(\?<?[=!]/.test(pattern)) return 'lookaround';
  if (/\\[1-9]/.test(pattern)) return 'a backreference';
  for (const [, low, high] of pattern.matchAll(/\{(\d+)(?:,(\d*))?\}/g)) {
    if (Math.max(Number(low), Number(high || 0)) > RE2_MAX_REPEAT) return `a repeat count above ${RE2_MAX_REPEAT}`;
  }
  return null;
}

const tool = (name) => TOOLS.find((entry) => entry.name === name);

describe('Core tool schemas', () => {
  it('advertise only patterns that compile as Go RE2', () => {
    const patterns = TOOLS.flatMap((entry) => schemaPatterns(entry.inputSchema, entry.name));
    assert.ok(patterns.length > 20, 'the walk reaches the tool schemas');
    const broken = patterns.filter(({ pattern }) => re2Problem(pattern))
      .map(({ at, pattern }) => `${at}: ${pattern} has ${re2Problem(pattern)}`);
    assert.deepEqual(broken, []);
  });

  it('keep the length bounds and refused characters of an input reference', () => {
    const reference = tool('send_message').inputSchema.properties.decision_id;
    const covers = tool('send_message').inputSchema.properties.covers;
    assert.match(covers.description, /every input this action handles and settles/);
    assert.doesNotMatch(covers.description, /Leave it out when you handle decision_id alone/);
    validateInput(reference, 'e'.repeat(4096));
    assert.throws(() => validateInput(reference, 'e'.repeat(4097)), /too long/);
    assert.throws(() => validateInput(reference, ''), /invalid format/);
    for (const refused of ['a b', 'a[b', 'a]b', 'a\u0000b', 'a\u001fb', 'a\u007fb']) {
      assert.throws(() => validateInput(reference, refused), /invalid format/);
    }
  });

  it('keep the length bound of a viking uri, and let list take the bare root', () => {
    const read = tool('openviking_read').inputSchema.properties.uri;
    validateInput(read, `viking://${'a'.repeat(2000)}`);
    assert.throws(() => validateInput(read, `viking://${'a'.repeat(2001)}`), /too long/);
    assert.throws(() => validateInput(read, 'viking://'), /invalid format/);
    const list = tool('openviking_list').inputSchema.properties.uri;
    validateInput(list, 'viking://');
    assert.throws(() => validateInput(list, `viking://${'a'.repeat(2001)}`), /too long/);
  });
});

// Every part of a description that speaks of IMs, wherever it sits: an id the
// catalog does not know would silently drop its text on every instance.
function connectorParts(description, at, found = []) {
  if (!Array.isArray(description)) return found;
  description.forEach((part, index) => {
    if (typeof part === 'object' && part !== null) found.push({ at: `${at}[${index}]`, ids: part.on });
  });
  return found;
}

function toolParts() {
  return TOOLS.flatMap((entry) => [
    ...connectorParts(entry.description, `${entry.name}.description`),
    ...connectorParts(entry.botOnlyDescription, `${entry.name}.botOnlyDescription`),
    ...Object.entries(entry.inputSchema.properties ?? {}).flatMap(([key, property]) =>
      connectorParts(property?.description, `${entry.name}.${key}`)),
  ]);
}

// The IMs a rendered tool surface names. `email` is left out: it is also a kind
// of non-chat event, which the tools speak of on every instance.
const IM_NAMES = /\b(lark|slack|weixin|telegram|onebot|dingtalk)\b|\bQQ\b/g;
function namedIms(text) {
  return [...new Set([...text.matchAll(IM_NAMES)].map((match) => match[1]?.toLowerCase() ?? 'qq'))];
}

function surface(connectors) {
  return TOOLS.map((entry) => {
    const definition = toolDefinition(entry, { connectors });
    return {
      name: entry.name,
      description: definition.description,
      fields: Object.fromEntries(Object.entries(definition.inputSchema.properties)
        .map(([key, property]) => [key, property.description])),
    };
  });
}

describe('tool descriptions follow the instance connectors', () => {
  it('names only connectors the catalog has', () => {
    assert.deepEqual([...BUILTIN_CONNECTORS].sort(), [...CONNECTOR_IDS].sort());
    const unknown = toolParts().filter(({ ids }) => !Array.isArray(ids) || ids.some((id) => !CONNECTOR_IDS.includes(id)));
    assert.deepEqual(unknown, []);
    assert.ok(toolParts().length > 10, 'the walk reaches the parts');
  });

  it('speaks of no IM the instance does not run', () => {
    for (const connector of CONNECTOR_IDS) {
      // A QQ number is what OneBot shows its people as, so either name is fine there.
      const allowed = new Set([connector, ...(connector === 'onebot' ? ['qq'] : []), ...(connector === 'qq' ? ['onebot'] : [])]);
      for (const { name, description, fields } of surface([connector])) {
        for (const [where, text] of [['', description], ...Object.entries(fields)]) {
          const foreign = namedIms(String(text)).filter((im) => !allowed.has(im));
          assert.deepEqual(foreign, [], `${connector} ${name}${where ? `.${where}` : ''}: ${text}`);
        }
      }
    }
  });

  it('leaves no field without a description, and keeps every text in one piece', () => {
    for (const connectors of [...CONNECTOR_IDS.map((id) => [id]), CONNECTOR_IDS]) {
      for (const { name, description, fields } of surface(connectors)) {
        assert.ok(typeof description === 'string' && description.trim(), `${connectors.join('+')} ${name}`);
        assert.doesNotMatch(description, /\s{2,}|\s$/, `${connectors.join('+')} ${name}`);
        const raw = TOOLS.find((entry) => entry.name === name);
        for (const [field, text] of Object.entries(fields)) {
          if (!Array.isArray(raw.inputSchema.properties[field]?.description)) continue;
          // A field whose whole text belongs to an IM carries a stand-in (otherwise),
          // so a description that is rendered from parts is never left empty.
          assert.ok(typeof text === 'string' && text.trim(), `${connectors.join('+')} ${name}.${field}`);
          assert.doesNotMatch(text, /\[object Object\]/, `${connectors.join('+')} ${name}.${field}`);
        }
      }
    }
  });

  it('tells an instance that runs them all what each one takes', () => {
    const all = new Map(surface(CONNECTOR_IDS).map(({ name, description, fields }) => [name, { description, fields }]));
    assert.match(all.get('list_chats').description, /Slack returns one page/);
    assert.match(all.get('list_chats').description, /DingTalk lists groups visible/);
    assert.match(all.get('list_chats').description, /OneBot also lists the private chats/);
    assert.match(all.get('list_chats').description, /On Lark, as: "user"/);
    for (const [im, pattern] of [['Lark: pass the image_key', /Lark: pass the image_key/], ['slack', /Slack: message_id/],
      ['weixin', /Weixin: only message_id/], ['telegram', /Telegram: only message_id/], ['onebot', /OneBot: only message_id/]]) {
      assert.match(all.get('get_message_media').description, pattern, im);
    }
    assert.match(all.get('send_message').fields.mention_user_ids, /Lark: open_ids/);
    assert.match(all.get('send_message').fields.mention_user_ids, /OneBot: QQ numbers/);
    assert.match(all.get('send_message').fields.file_path, /On Lark, audio/);
    assert.equal(descriptionText(['a', { on: ['lark'], text: 'b' }, { on: ['slack'], text: 'c' }], ['slack']), 'a c');
  });
});
