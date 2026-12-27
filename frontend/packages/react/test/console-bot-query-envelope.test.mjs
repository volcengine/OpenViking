import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const load = (name) =>
  import(pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, `${name}.js`)));
const {
  buildVikingBotMessage,
  presentVikingBotMessage,
  sourceDirectoryReferences,
} = await load('console-bot-message');
const { readNativeMessages, writeNativeParts } = await load(
  'console-native-messages',
);
const { nativeChatInput } = await load('console-native-input');
const { messageText } = await load('bot-message-groups');
const references = [
  {
    type: 'directory',
    uri: 'viking://user/default/sessions',
    name: 'sessions',
  },
  { type: 'file', uri: 'viking://resources/a`b.md', name: 'a`b.md' },
];
const user = (text, extra = {}) => ({
  id: 'user',
  role: 'user',
  parts: [{ type: 'text', text, format: 'markdown' }],
  ...extra,
});

test('reference envelopes display the exact query while raw references and native storage remain intact', () => {
  for (const query of [
    '我要整理一份周报/日报，并设置定时更新',
    '  # 原始问题\n\n### 用户问题\n后续正文\n\n### 引用资料\n用户自己的内容  ',
    '',
  ]) {
    const raw = buildVikingBotMessage(query, references);
    const attachment = { type: 'attachment', name: 'notes.pdf' };
    const original = user(raw, {
      parts: [{ type: 'text', text: raw }, attachment],
    });
    const snapshot = structuredClone(original);
    const presented = presentVikingBotMessage(original);
    assert.deepEqual(presented.references, references);
    assert.equal(presented.parts[0].displayText, query);
    assert.equal(presented.parts[0].format, 'plain');
    assert.equal(presented.parts[0].text, raw);
    assert.equal(presented.parts[1], attachment);
    assert.equal(messageText(presented), query.trim());
    assert.deepEqual(sourceDirectoryReferences(presented.parts[0].text), [
      references[0].uri,
    ]);
    assert.deepEqual(writeNativeParts(presented.parts), [
      { type: 'text', text: raw },
    ]);
    assert.equal(
      nativeChatInput({
        sessionId: 's',
        text: query,
        references,
        attachments: [],
      }).message,
      raw,
    );
    assert.deepEqual(original, snapshot);
    assert.equal(presentVikingBotMessage(presented), presented);
  }
});

test('ordinary queries, assistant replies and malformed lookalike envelopes remain unchanged', () => {
  const raw = buildVikingBotMessage('question', references);
  for (const original of [
    user('### 引用资料\n我自己写的内容\n\n### 用户问题\n正文'),
    user(raw.replace('- 目录：', '- 其他：')),
    user(raw.replace('\n\n### 用户问题\n', '\n\n### 用户问题：\n')),
    user(raw, { role: 'assistant' }),
    user(raw, { role: 'system' }),
  ]) {
    assert.equal(presentVikingBotMessage(original), original);
  }
});

test('native text-part and content histories both display only the original query', () => {
  const raw = buildVikingBotMessage('历史问题', references);
  const histories = readNativeMessages([
    { id: 'parts', role: 'user', parts: [{ type: 'text', text: raw }] },
    { id: 'content', role: 'user', content: raw },
  ]);
  for (const message of histories) {
    const presented = presentVikingBotMessage(message);
    assert.equal(messageText(presented), '历史问题');
    assert.equal(presented.parts[0].text, raw);
  }
});
