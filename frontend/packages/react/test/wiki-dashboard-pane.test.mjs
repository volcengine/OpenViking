import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import {
  OpenVikingProvider,
  WikiDashboardPane,
} from './helpers/internal-hooks.mjs';
import { mount, ok, recordingFetch } from './helpers/module-dom.mjs';

test('Wiki module binds operation URIs and resets local filters when the document changes', async () => {
  const record = {
    match_text: 'two approvals',
    problem_description: 'Approval policy differs',
    reason: 'Two references disagree',
    severity: 'high',
    state: 'unfixed',
    begin_time: 100,
    fix_time: null,
    fix_plan: '',
    resolution_basis: '',
  };
  const fetch = recordingFetch(({ path }) =>
    path.endsWith('/stat')
      ? ok({ isDir: false })
      : ok(
          `two approvals\n<!-- CONFLICTS_CONTENT\n${JSON.stringify(record)}\n-->`,
        ),
  );
  const events = [];
  const render = (uri) =>
    h(
      OpenVikingProvider,
      { fetch },
      h(WikiDashboardPane, {
        uri,
        kind: 'file',
        onOpenUri: (...args) => events.push(['open', ...args]),
      }),
    );
  const first = 'viking://user/alice/resources/wiki/first.md';
  const next = first.replace('first.md', 'next.md');
  const view = await mount(render(first));
  assert.doesNotMatch(view.container.textContent, /first\.md/);
  const action = view.container.querySelector('button[aria-label="Open file"]');
  assert.ok(action?.querySelector('svg'));
  assert.equal(action.textContent, '');
  await act(async () =>
    view.container.querySelector('[aria-haspopup="listbox"]').click(),
  );
  await act(async () =>
    [...document.querySelectorAll('[role="option"]')]
      .find((el) => el.textContent === 'Low')
      .click(),
  );
  assert.match(view.container.textContent, /No matching conflicts/);
  await view.render(render(next));
  assert.match(
    view.container.querySelector('[aria-haspopup="listbox"]').textContent,
    /All/,
  );
  assert.match(view.container.textContent, /Approval policy differs/);
  await act(async () =>
    view.container.querySelector('button[aria-label="Open file"]').click(),
  );
  assert.deepEqual(events.at(-1), ['open', next]);
  await view.unmount();
});

test('File Wiki dashboard displays native version and conflict metadata and filters pending records', async () => {
  const uri = 'viking://resources/team-experiences/approvals.md';
  const pending = {
    match_text: 'Two approvals.',
    problem_description: 'Approval count differs',
    reason: 'Sources disagree',
    severity: 'high',
    state: 'unfixed',
    begin_time: 100,
    fix_time: null,
    fix_plan: '',
    resolution_basis: '',
    conflict_type: 'fact',
    resolved_by: '',
  };
  const fixed = {
    ...pending,
    match_text: 'Review after approval.',
    problem_description: 'Review order differs',
    state: 'fixed',
    fix_time: 120,
    fix_plan: 'Reviewed the current policy',
    resolution_basis: '人工修复',
    conflict_type: 'opinion',
    resolved_by: 'reviewer',
  };
  const snapshot = 'c285195fb03809e631f2715258866890296b0fa0';
  const fetch = recordingFetch(({ path, uri: resource }) => {
    if (path.endsWith('/stat')) return ok({ isDir: false });
    if (path.endsWith('/snapshot/versions'))
      return ok({
        versions: [
          resource === uri ? { version_number: 4 } : { oid: snapshot },
        ],
      });
    return ok(
      `Two approvals.\nReview after approval.\n<!-- CONFLICTS_CONTENT\n${JSON.stringify(pending)},${JSON.stringify(fixed)}\n-->`,
    );
  });
  const render = (resource) =>
    h(
      OpenVikingProvider,
      { fetch },
      h(WikiDashboardPane, { uri: resource, kind: 'file', locale: 'zh-CN' }),
    );
  const view = await mount(render(uri));
  try {
    assert.match(view.container.textContent, /当前版本V4/);
    assert.match(view.container.textContent, /事实冲突/);
    assert.match(view.container.textContent, /观点冲突/);
    assert.match(view.container.textContent, /冲突处理方: reviewer/);
    const pendingButton = [
      ...view.container.querySelectorAll('button[aria-pressed]'),
    ].find((button) => button.textContent === '待确认');
    assert.ok(pendingButton);
    await act(async () => pendingButton.click());
    assert.equal(pendingButton.getAttribute('aria-pressed'), 'true');
    assert.match(view.container.textContent, /Approval count differs/);
    assert.doesNotMatch(view.container.textContent, /Review order differs/);
    assert.equal(fetch.countOf('/api/v1/snapshot/versions'), 1);
    await view.render(render(uri.replace('approvals.md', 'review.md')));
    assert.match(view.container.textContent, /当前版本c285195f/);
    assert.ok(view.container.querySelector(`[title="${snapshot}"]`));
  } finally {
    await view.unmount();
  }
});
