import assert from 'node:assert/strict';
import test from 'node:test';
import {
  initHitlI18n,
  card,
  chooseDirectory,
  click,
  directoryFetch,
  mountHitl,
  settle,
  submit,
} from './helpers/console-hitl.mjs';

const description = '请选择要整理成 Wiki 的文件所在目录';
const source = card('compile_source', '来源目录', { description });

test('the native source picker matches the console without repeating backend help', async () => {
  await initHitlI18n('en');
  const view = await mountHitl([source], { fetch: directoryFetch([]) });
  try {
    await view.start();
    assert.equal(
      view.props.interaction.request.question,
      'Select source directories for Wiki',
    );
    assert.equal(
      view.container.querySelector('[aria-haspopup=dialog]').textContent,
      'Select a directory',
    );
    assert.equal(view.container.querySelector('.arco-form-extra'), null);
    assert.doesNotMatch(view.container.textContent, new RegExp(description));
  } finally {
    await view.unmount();
  }
});

test('a suggested shared root stays unselected until the user chooses it', async (t) => {
  await initHitlI18n('en');
  t.after(() => initHitlI18n('zh'));
  const uri = 'viking://resources';
  const view = await mountHitl(
    [
      card('compile_source', '来源目录', { suggested_values: [uri] }),
      card('compile_name', 'Name'),
    ],
    { fetch: directoryFetch([uri]) },
  );
  try {
    await view.start();
    assert.equal(
      view.container.querySelector('[aria-haspopup=dialog]').textContent,
      'Select a directory',
    );
    assert.equal(
      view.container.querySelector('button[type=submit]').disabled,
      true,
    );
    await chooseDirectory(view, uri);
    assert.equal(
      view.container.querySelector('.ov-viking-bot__compile-source-uri')
        .textContent,
      uri,
    );
    assert.ok(
      view.container.querySelector(
        '.ov-viking-bot__compile-selector-chevron svg',
      ),
    );
    assert.equal(
      view.container.querySelector('button[type=submit]').disabled,
      false,
    );
    const remove = view.container.querySelector(
      '.ov-viking-bot__compile-source-remove',
    );
    assert.ok(remove);
    await click(remove);
    await settle();
    assert.equal(
      view.container.querySelector('.ov-viking-bot__compile-source-tags'),
      null,
    );
    assert.equal(
      view.container.querySelector('button[type=submit]').disabled,
      true,
    );
    assert.equal(view.requests.length, 1);
    await click(view.container.querySelector('[aria-haspopup=dialog]'));
    await settle();
    const picker = document.querySelector('.ov-context-picker');
    assert.equal(picker.querySelector('[role=treeitem] input').checked, false);
    await click(
      picker.querySelector('.ov-context-picker__actions button:first-child'),
    );
    assert.equal(
      view.container.querySelector('.ov-viking-bot__compile-source-tags'),
      null,
    );
  } finally {
    await view.unmount();
  }
});

test('source defaults follow attached directories, can open the URI, and submit the selected list', async () => {
  const uri = 'viking://resources/docs';
  let opened;
  const view = await mountHitl([source], {
    fetch: directoryFetch([uri]),
    onOpenUri: (uri) => {
      opened = uri;
    },
  });
  try {
    await view.start([{ uri, name: 'docs', type: 'directory' }]);
    await click(
      view.container.querySelector('.ov-viking-bot__compile-source-uri'),
    );
    assert.equal(opened, uri);
    assert.equal(document.querySelector('.ov-context-picker'), null);
    await submit(view);
    assert.deepEqual(JSON.parse(view.requests[1].text).answers[0].value, [uri]);
  } finally {
    await view.unmount();
  }
});

test('an excluded or unreadable attached directory remains unselected', async () => {
  const uri = 'viking://resources/docs';
  for (const explicitEmpty of [true, false]) {
    const view = await mountHitl(
      [
        card(
          'compile_source',
          'Source',
          explicitEmpty ? { suggested_values: [] } : {},
        ),
      ],
      {
        fetch: directoryFetch([], (uri) => ({
          uri,
          isDir: true,
          access: explicitEmpty ? 'manage' : 'denied',
        })),
      },
    );
    try {
      await view.start([{ uri, name: 'docs', type: 'directory' }]);
      assert.equal(
        view.container.querySelector('.ov-viking-bot__compile-source-tags'),
        null,
      );
      assert.equal(
        view.container.querySelector('button[type=submit]').disabled,
        true,
      );
    } finally {
      await view.unmount();
    }
  }
});

test('manual source entry retains backend help when no filesystem is connected', async () => {
  const view = await mountHitl([source]);
  try {
    await view.start();
    assert.equal(view.props.interaction.request.description, description);
    assert.ok(view.container.querySelector('textarea[name=answer]'));
  } finally {
    await view.unmount();
  }
});

test('a host-provided source form keeps its own description', async () => {
  const view = await mountHitl([source], {
    fetch: directoryFetch([]),
    hitl: {
      cards: {
        compile_source: {
          createRequest: () => ({
            kind: 'text',
            question: 'Host source',
            description,
          }),
        },
      },
    },
  });
  try {
    await view.start();
    assert.equal(view.props.interaction.request.question, 'Host source');
    assert.equal(
      document.getElementById(
        view.container
          .querySelector('[name=answer]')
          .getAttribute('aria-describedby'),
      )?.textContent,
      description,
    );
  } finally {
    await view.unmount();
  }
});
