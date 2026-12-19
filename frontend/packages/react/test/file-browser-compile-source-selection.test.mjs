import assert from 'node:assert/strict';
import test from 'node:test';
import { initI18n } from '@openviking/react/i18n';
import {
  fixture,
  tree,
  mount,
  target,
  openAction,
  workflow,
  ok,
  button,
  click,
} from './helpers/preview-native-dom.mjs';

test('取消首个编译源目录时保留目录树且不重新读取目录', async () => {
  await initI18n('en');
  const resources = 'viking://resources';
  const parent = `${resources}/source`;
  const experiences = `${parent}/experiences`;
  const peers = `${parent}/peers`;
  const config = {
    to: target,
    from: [experiences, peers],
    skill: `${parent}/skill`,
    auto_update: false,
    update_schedule: null,
  };
  const directories = {
    'viking://': [{ uri: resources, isDir: true }],
    [resources]: [
      { uri: target, isDir: true, tags: ['compile_target=true'] },
      { uri: parent, isDir: true },
    ],
    [parent]: [experiences, peers].map((uri) => ({ uri, isDir: true })),
  };
  const fetch = fixture(
    target,
    true,
    ({ path, uri }) => {
      if (path.endsWith('/compile/config')) return ok(config);
      if (path.endsWith('/fs/ls')) return ok(directories[uri] ?? []);
    },
    [{ to: target }],
  );
  const view = await mount(tree(fetch, target));
  const picker = () => document.querySelector('.ov-compile-picker');
  const row = (uri) =>
    picker().querySelector(`[data-file-tree-row-id="${uri}"]`);
  const checkbox = (uri) => row(uri).querySelector('input[type="checkbox"]');
  const openSources = () =>
    click(workflow().querySelector('[aria-label="Source directories"]'));

  try {
    await openAction('Compile configuration');
    await openSources();
    assert.equal(checkbox(experiences).checked, true);
    assert.equal(checkbox(peers).checked, true);
    const branch = row(parent);
    assert.equal(branch.getAttribute('aria-expanded'), 'true');
    const listings = fetch.countOf('/api/v1/fs/ls');

    // 取消勾选后立刻检查：重新初始化期间不能退回加载态，
    // 整块替换会让行、展开状态和滚动位置一起消失。
    await click(checkbox(experiences));
    assert.equal(checkbox(experiences).checked, false);
    assert.equal(checkbox(peers).checked, true);
    assert.equal(fetch.countOf('/api/v1/fs/ls'), listings);
    assert.ok(row(parent) === branch, '取消首项后目录行应保留');
    assert.equal(
      picker().querySelector('.ov-file-tree__state'),
      null,
      '取消勾选后不应出现加载占位',
    );
    assert.equal(
      row(parent).getAttribute('aria-expanded'),
      'true',
      '取消勾选后目录展开状态应保留',
    );
    assert.equal(
      picker().querySelectorAll('[data-file-tree-row-id]').length > 0,
      true,
      '取消勾选后目录行不应清空',
    );

    await click(checkbox(peers));
    assert.equal(checkbox(peers).checked, false);
    assert.equal(fetch.countOf('/api/v1/fs/ls'), listings);
    assert.ok(row(parent) === branch, '清空选择后目录行应保留');

    await click(button('Cancel', picker()));
    await openSources();
    assert.equal(checkbox(experiences).checked, true);
    assert.equal(checkbox(peers).checked, true);
  } finally {
    await view.unmount();
  }
});
