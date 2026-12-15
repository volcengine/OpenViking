import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement as h } from 'react';
import * as tree from '@openviking/react/components/file-tree';
import * as browser from '@openviking/react/modules/file-browser';
import * as terminal from '@openviking/react/modules/console';
import { OpenVikingProvider } from '@openviking/react/client';
import { ScopeCascade } from '@openviking/react/modules/scope-cascade';
import { VikingBotInteraction } from '@openviking/react/components/viking-bot/interaction';

import { StackedNotification } from '@openviking/react/modules/console/stacked-notification';
import { mount, recordingFetch, ok, settle } from './helpers/module-dom.mjs';

test('only public task entries are shipped, and static rows preserve URI identity', () => {
  for (const [api, name] of [
    [tree, 'FileTreeSpinner'],
    [browser, 'AclModal'],
    [terminal, 'ConsoleActivationStatus'],
    [terminal, 'ConsoleActivationCard'],
  ])
    assert.equal(name in api, false);
  const uri = 'viking://resources/a';
  const nodes = [
    {
      uri,
      children: [
        { uri: uri + '/b' },
        { uri: uri + '/c', name: 'empty', children: [] },
      ],
    },
  ];
  const rows = tree.toFileTreeRows(nodes);
  assert.deepEqual(
    rows.map(({ id, name, type, depth, hasChildren }) => [
      id,
      name,
      type,
      depth,
      hasChildren,
    ]),
    [
      [uri, 'a', 'directory', 0, true],
      [uri + '/b', 'b', 'file', 1, false],
      [uri + '/c', 'empty', 'directory', 1, false],
    ],
  );
  assert.equal(tree.toFileTreeRows(nodes, new Set()).length, 1);
});

test('a changed default directory does not restart tree loading after mount', async () => {
  const root = 'viking://resources';
  const fetch = recordingFetch(({ uri }) =>
    ok(
      uri === root
        ? ['a', 'b'].map((name) => ({ uri: root + '/' + name, isDir: true }))
        : [],
    ),
  );
  const page = (name) =>
    h(
      OpenVikingProvider,
      { fetch },
      h(browser.FileBrowser, {
        rootUri: root,
        defaultExpandedPathUri: root + '/' + name,
      }),
    );
  const view = await mount(page('a'));
  try {
    await settle();
    const loaded = (name) =>
      fetch.calls.filter(
        (c) => c.uri === root + '/' + name && c.path.endsWith('/ls'),
      ).length;
    assert.ok(loaded('a'));
    await view.render(page('b'));
    await settle();
    assert.equal(loaded('b'), 0);
  } finally {
    await view.unmount();
  }
});

test('missing callbacks never leave a selectable option', async () => {
  const data = { options: [{ id: 'a', label: 'A' }], selectedKey: 'a' };
  const view = await mount(h(ScopeCascade, { levels: [data] }));
  try {
    assert.equal(view.container.querySelector('button').disabled, true);
    await view.render(h(ScopeCascade, { levels: [{ inline: true, ...data }] }));
    assert.equal(
      view.container
        .querySelector('[role=option]')
        .getAttribute('aria-disabled'),
      'true',
    );
  } finally {
    await view.unmount();
  }
});

test('valid input without a submit receiver cannot submit', async () => {
  const request = { kind: 'text', required: false, multiline: false };
  const view = await mount(h(VikingBotInteraction, { request }));
  try {
    const submit = () => view.container.querySelector('button[type=submit]');
    assert.equal(submit().disabled, true);
    const answers = [];
    await view.render(
      h(VikingBotInteraction, { request, onSubmit: (a) => answers.push(a) }),
    );
    await act(async () => submit().click());
    assert.equal(answers.length, 1);
  } finally {
    await view.unmount();
  }
});

for (const style of ['native', 'workbench', 'standalone']) {
  test(
    style + ' renders host notices and returns the original ID once',
    async () => {
      const removed = [];
      const notices = [
        {
          id: 'task:test',
          type: 'normal',
          content: 'host-content',
          duration: 0,
        },
      ];
      const remove = (id) => removed.push(id);
      const view = await mount(
        style === 'standalone'
          ? h(StackedNotification, { notices, onRemove: remove })
          : h(terminal.TaskNoticeCenter, {
              locale: 'zh-CN',
              notificationStyle: style,
              extraNotices: notices,
              onRemoveExtraNotice: remove,
            }),
      );
      try {
        const notice = [...document.querySelectorAll('.ov-notification')].find(
          (n) => n.textContent.includes('host-content'),
        );
        assert.ok(notice);
        await act(async () => notice.querySelector('button').click());
        assert.deepEqual(removed, ['task:test']);
      } finally {
        await view.unmount();
      }
    },
  );
}

test('a persistent host notice with no removal receiver has no inert close button', async () => {
  const view = await mount(
    h(terminal.TaskNoticeCenter, {
      locale: 'zh-CN',
      extraNotices: [{ id: 'keep', type: 'info', content: 'persistent' }],
    }),
  );
  try {
    const card = document.querySelector('.ov-task-notice-card');
    assert.equal(card.textContent.includes('persistent'), true);
    assert.equal(card.querySelector('button'), null);
  } finally {
    await view.unmount();
  }
});
