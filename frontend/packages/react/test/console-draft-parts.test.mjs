import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const load = (name) =>
  import(pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, `${name}.js`)));
const { draftParts } = await load('console-draft-parts');

const file = {
  name: 'a`b.md',
  type: 'file',
  uri: 'viking://resources/a`b.md',
};
const directory = {
  name: 'notes',
  type: 'directory',
  uri: 'viking://user/default/memories/notes',
};

test('a draft with references retains the complete model prompt in the timeline', () => {
  const [part, ...rest] = draftParts({
    text: '  Review this\n\n### 用户问题\nDo not lose this.  ',
    attachments: [],
    references: [file, directory, { ...file }],
  });
  assert.equal(rest.length, 0);
  assert.equal(part.type, 'text');
  // The prompt is Markdown, so its headings render; plain text the user typed stays literal.
  assert.equal(part.format, 'markdown');
  // The opening instruction, each reference once, then the question as typed.
  assert.match(part.text, /^请按“用户问题”处理本轮请求。/);
  assert.ok(
    part.text.includes(
      `### 引用资料\n- 文件：\`\` ${file.uri} \`\`\n- 目录：\` ${directory.uri} \`\n\n### 用户问题\n`,
    ),
  );
  assert.equal(part.text.match(/- 文件：/g).length, 1);
  assert.ok(
    part.text.endsWith('  Review this\n\n### 用户问题\nDo not lose this.  '),
  );
});

test('a draft without references is the text as typed, next to its attachments', () => {
  const attachment = {
    name: 'notes.pdf',
    mimeType: 'application/pdf',
    previewUrl: 'blob:notes',
  };
  assert.deepEqual(
    draftParts({ text: 'Summarise', attachments: [attachment] }),
    [
      { type: 'text', text: 'Summarise', format: 'plain' },
      {
        type: 'attachment',
        name: 'notes.pdf',
        mimeType: 'application/pdf',
        previewUrl: 'blob:notes',
      },
    ],
  );
  // A reference-only draft still retains the complete backend prompt.
  const [only] = draftParts({ text: '', attachments: [], references: [file] });
  assert.match(only.text, /### 用户问题\n$/);
});

test('a URI that breaks the reference envelope is rejected', () => {
  assert.throws(
    () =>
      draftParts({
        text: 'Review',
        attachments: [],
        references: [{ ...file, uri: `${file.uri}\nextra` }],
      }),
    /Invalid VikingBot reference URI/,
  );
});

test('the native request sends the same complete prompt retained in the timeline', async () => {
  const { nativeChatInput } = await load('console-native-input');
  // A directory-only draft: no question typed, which is the case the reviewer asked about.
  const draft = { text: '', attachments: [], references: [directory] };
  const retained = draftParts(draft)
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('');
  const sent = nativeChatInput({
    sessionId: 's',
    text: draft.text,
    references: draft.references,
    attachments: [],
  }).message;
  assert.equal(sent, retained);
  // Hiding the envelope from the bubble must not remove the model instruction.
  assert.match(sent, /先询问用户意图，不自行执行操作/);
});
