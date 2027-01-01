import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { ok, recordingFetch } from './helpers/module-dom.mjs';
import {
  initHitlI18n,
  card,
  click,
  input,
  mountHitl,
  settle,
} from './helpers/console-hitl.mjs';

const target = 'viking://resources/notes_wiki';

// An output-type card cannot be defaulted, so the flow asks each question instead of showing
// the summary and the target field is what the user sees.
const mount = async () => {
  const fetch = recordingFetch(({ uri }) =>
    ok({ uri, isDir: true, access: 'write' }),
  );
  const view = await mountHitl(
    [
      card('compile_output_type', 'Output type', {
        options: [{ label: 'Wiki', value: 'wiki' }],
        suggested_value: 'wiki',
      }),
      card('compile_target', 'Target', { suggested_value: target }),
    ],
    { fetch, locale: 'en-US' },
  );
  await view.start();
  return view;
};

const trigger = (view) =>
  view.container.querySelector('.ov-viking-bot__compile-target button');

/** The summary offers "Customize"; answering each question is where the fields appear. */
const customize = async (view) => {
  await settle();
  const button = [...view.container.querySelectorAll('button')].find(
    (node) => node.textContent === 'Customize',
  );
  assert.ok(button, 'expected the summary to offer Customize');
  await click(button);
  await settle();
};

const answerOutputType = async (view) => {
  await settle();
  const option = view.container.querySelector(
    '.ov-viking-bot__interaction-choice input',
  );
  if (option) {
    await click(option);
    await settle();
  }
  const next = [...view.container.querySelectorAll('button')].find((node) =>
    /Next|Submit/.test(node.textContent ?? ''),
  );
  if (next) {
    await click(next);
    await settle();
  }
};

beforeEach(() => initHitlI18n('en'));

test('the output directory opens the directory picker, which offers a child directory', async () => {
  const view = await mount();
  try {
    await customize(view);
    await answerOutputType(view);
    const open = trigger(view);
    assert.ok(open, 'expected a directory picker trigger');
    await click(open);
    await settle();
    const dialog = document.querySelector('.ov-context-picker');
    assert.ok(dialog, 'expected the directory picker to open');
    assert.match(dialog.textContent, /New subdirectory/);
  } finally {
    await view.unmount();
  }
});

for (const parent of ['viking://resources', 'viking://user/alice/resources']) {
  test(`creates the first output directory under ${parent}`, async () => {
    const personal = parent !== 'viking://resources';
    const fetch = recordingFetch(({ path, uri, body }) => {
      if (path.endsWith('/ls'))
        return ok(
          uri === 'viking://' || !uri
            ? [{ uri: parent, name: 'resources', isDir: true }]
            : [],
        );
      if (path.endsWith('/mkdir') && body.uri !== parent + '/first') {
        return Promise.resolve(new Response(null, { status: 403 }));
      }
      return ok({ uri, isDir: true, access: 'manage' });
    });
    const view = await mountHitl(
      [
        card('compile_output_type', 'Output type', {
          options: [{ label: 'Wiki', value: 'wiki' }],
          suggested_value: 'wiki',
        }),
        card('compile_target', 'Target', {}),
      ],
      { fetch, locale: 'en-US' },
    );
    try {
      await view.start();
      await settle();
      // A target without a suggestion cannot be defaulted, so the questions start immediately.
      const summary = [...view.container.querySelectorAll('button')].find(
        (node) => node.textContent === 'Customize',
      );
      if (summary) {
        await customize(view);
      }
      await answerOutputType(view);
      await click(trigger(view));
      await settle();
      const dialog = document.querySelector('.ov-viking-bot__target-picker');
      if (personal) {
        const root = dialog.querySelector(
          '[role="treeitem"][aria-label="resources"]',
        );
        assert.ok(root, dialog.textContent);
        await click(root.querySelector('button') ?? root);
        await settle();
        assert.equal(
          dialog.querySelector('.ov-context-picker__actions button:last-child')
            .disabled,
          true,
        );
      }
      const create = [...dialog.querySelectorAll('button')].find((button) =>
        button.textContent.includes('New subdirectory'),
      );
      assert.equal(create.disabled, false);
      await click(create);
      const form = document.querySelector(
        '.ov-viking-bot__create-directory form',
      );
      assert.ok(form.textContent.includes(parent), form.textContent);
      await input(form.querySelector('input'), 'first');
      await click(form.querySelector('button[type=submit]'));
      await settle();
      const picker = document.querySelector('.ov-viking-bot__target-picker');
      assert.match(picker.textContent, /first/);
      assert.deepEqual(
        fetch.calls
          .filter(({ path }) => path.endsWith('/mkdir'))
          .map(({ body }) => body.uri),
        [parent + '/first'],
      );
    } finally {
      await view.unmount();
    }
  });
}
