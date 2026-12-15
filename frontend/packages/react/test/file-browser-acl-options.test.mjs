import assert from 'node:assert/strict';
import test from 'node:test';
import { initI18n } from '@openviking/react/i18n';
import {
  act,
  failure,
  fixture,
  initial,
  level,
  mount,
  ok,
  open,
  settle,
  tree,
  writes,
} from './helpers/acl-dom.mjs';
import { deferred } from './helpers/module-dom.mjs';
import { toastContent } from './helpers/feedback-dom.mjs';

test('equivalent request options preserve confirmation and requests during locale changes', async (t) => {
  t.after(() => initI18n('en'));
  const fetch = fixture();
  const render = (locale) => tree(fetch, { locale }, { resourceId: 'shared' });
  const view = await mount(render('en-US'));
  try {
    await open();
    await level('user:alice', 'Can read');
    const gets = fetch.countOf('/api/v1/acl');
    assert.ok(document.querySelector('.ov-file-browser-acl__confirmation'));
    await act(() => initI18n('zh'));
    await view.render(render('zh-CN'));
    assert.equal(fetch.countOf('/api/v1/acl'), gets);
    assert.match(
      document.querySelector('.ov-file-browser-acl__confirmation').textContent,
      /停止继承上级权限/,
    );
  } finally {
    await view.unmount();
  }
});

test('equivalent request options do not cancel a pending save or lose its success notification', async (t) => {
  t.after(() => initI18n('en'));
  const pending = deferred();
  let notifications = 0;
  const notify = () => notifications++;
  const fetch = fixture((call) =>
    call.init.method === 'PUT' ? pending.promise : undefined,
  );
  const render = (locale) =>
    tree(
      fetch,
      {
        locale,
        acl: { onChange: notify },
      },
      { userId: 'alice', resourceId: 'shared' },
    );
  const view = await mount(render('en-US'));
  try {
    await open();
    await level('group:research', 'Can edit');
    const write = writes(fetch)[0];
    assert.ok(write);
    const gets = fetch.countOf('/api/v1/acl');
    await act(() => initI18n('zh'));
    await view.render(render('zh-CN'));
    assert.equal(write.init.signal.aborted, false);
    assert.equal(fetch.countOf('/api/v1/acl'), gets);
    const report = initial();
    await act(async () =>
      pending.resolve(
        await ok({
          ...report,
          direct_entries: write.body.entries,
          effective_entries: [
            ...report.inherited_entries.filter(
              (entry) =>
                !write.body.entries.some(
                  (item) => item.principal === entry.principal,
                ),
            ),
            ...write.body.entries,
          ],
        }),
      ),
    );
    await settle();
    assert.equal(notifications, 1);
    assert.equal(toastContent()?.textContent, '权限已保存');
    assert.doesNotMatch(
      document.querySelector('.ov-file-browser-acl [role="status"]')
        .textContent,
      /权限已保存/,
    );
    await act(() =>
      document.querySelector('[aria-label="关闭权限管理"]').click(),
    );
    await settle();
    assert.match(toastContent()?.textContent, /权限已保存/);
  } finally {
    await view.unmount();
  }
});

test('a host-known administrator appears once as a fixed named member', async (t) => {
  t.after(() => initI18n('en'));
  await initI18n('zh');
  const report = initial();
  report.effective_entries.push({ principal: 'user:default', level: 'manage' });
  const fetch = fixture((call) =>
    call.path.endsWith('/acl') && call.init.method === 'GET'
      ? ok(report)
      : undefined,
  );
  const view = await mount(
    tree(fetch, {
      locale: 'zh-CN',
      acl: { administratorUserId: 'default' },
    }),
  );
  try {
    await open();
    const rows = [...document.querySelectorAll('.ov-file-browser-acl__entry')];
    const admins = rows.filter(
      (row) =>
        row.querySelector('.ov-file-browser-acl__name')?.textContent ===
        'default',
    );
    assert.equal(admins.length, 1);
    assert.equal(
      admins[0].querySelector('.ov-file-browser-acl__badge')?.textContent,
      '管理员',
    );
    assert.equal(admins[0].querySelector('button'), null);
    assert.doesNotMatch(
      document.querySelector('.ov-file-browser-acl').textContent,
      /数据空间管理员|管理员始终保留隐式管理权限/,
    );
  } finally {
    await view.unmount();
  }
});

test('a failed ACL save does not announce success', async () => {
  const fetch = fixture((call) =>
    call.init.method === 'PUT' ? failure('Save denied') : undefined,
  );
  const view = await mount(tree(fetch));
  try {
    await open();
    await level('group:research', 'Can edit');
    assert.equal(writes(fetch).length, 1);
    assert.equal(document.querySelector('.arco-message-success'), null);
    assert.doesNotMatch(
      document.querySelector('.ov-file-browser-acl').textContent,
      /Permissions saved/,
    );
  } finally {
    await view.unmount();
  }
});

test('the ACL success toast uses app copy', async (t) => {
  t.after(() => initI18n('en'));
  await initI18n('en', { file_browser_acl_saved: 'Custom permissions saved' });
  const view = await mount(tree(fixture()));
  try {
    await open();
    await level('group:research', 'Can edit');
    assert.equal(toastContent()?.textContent, 'Custom permissions saved');
  } finally {
    await view.unmount();
  }
});
