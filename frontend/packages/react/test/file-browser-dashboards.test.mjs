import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { OpenVikingProvider as BrowserProvider } from '@openviking/react/client';
import { FileBrowser } from '@openviking/react/modules/file-browser';
import { OpenVikingProvider } from './helpers/internal-hooks.mjs';
import { useFileBrowser } from './helpers/internal-hooks.mjs';
import {
  mount,
  settle,
  ok,
  recordingFetch,
  deferred,
} from './helpers/module-dom.mjs';

const root = 'viking://user/alice/resources';
const wiki = `${root}/wiki`;

test('Wiki dashboard requires edit or manage access to the shared resource, including direct navigation', async () => {
  const sharedRoot = 'viking://resources';
  const target = `${sharedRoot}/team-experiences`;
  const directLink = `${target}/`;
  for (const access of ['read', 'write', 'manage']) {
    const fetch = recordingFetch(({ path, uri }) => {
      if (path.endsWith('/ls'))
        return ok(
          uri === sharedRoot
            ? [
                {
                  uri: target,
                  isDir: true,
                  access,
                  tags: ['compile_target=true'],
                },
              ]
            : [],
        );
      if (path.endsWith('/stat')) return ok({ uri, isDir: true, access });
      if (path.endsWith('/attrs')) {
        return ok({ uri: target, attrs: { tags: ['compile_target=true'] } });
      }
      if (path.endsWith('/configs')) return ok({ configs: [] });
      return ok('Summary');
    });
    const permission = deferred();
    const checkedUris = [];
    const ref = { current: null };
    const view = await mount(
      h(
        BrowserProvider,
        { fetch },
        h(FileBrowser, {
          ref,
          rootUri: sharedRoot,
          defaultUri: directLink,
          acl: {
            wikiDashboardRequiresWrite: (uri) => uri === target,
            resolvePermission(uri) {
              checkedUris.push(uri);
              return permission.promise;
            },
          },
          renderDashboard: () => h('p', null, 'Conflict dashboard content'),
        }),
      ),
    );
    try {
      await settle();
      const allowed = access !== 'read';
      const hasTab = () =>
        [...view.container.querySelectorAll('[role="tab"]')].some((tab) =>
          tab.textContent.includes('Dashboard'),
        );
      await act(async () => {
        await ref.current.openResource(directLink, {
          view: 'dashboard',
          reveal: false,
        });
      });
      await settle();
      assert.ok(checkedUris.length > 0);
      assert.deepEqual([...new Set(checkedUris)], [target]);
      assert.equal(hasTab(), false);
      assert.equal(
        view.container.textContent.includes('Conflict dashboard content'),
        false,
      );
      await act(async () => {
        permission.resolve(access);
      });
      await settle();
      assert.equal(hasTab(), allowed);
      assert.equal(
        view.container.textContent.includes('Conflict dashboard content'),
        allowed,
      );
      if (!allowed)
        assert.equal(
          fetch.calls.some(({ path }) => path.endsWith('/configs')),
          false,
        );
    } finally {
      await view.unmount();
    }
  }
});

let browser;
function Probe({ kinds, renderDashboard, currentUri = wiki }) {
  browser = useFileBrowser({
    rootUri: root,
    currentUri,
    onUriChange() {},
    dashboardKinds: kinds,
    renderDashboard,
  });
  return h(
    'div',
    null,
    browser.previewTabs?.find((tab) => tab.key === browser.previewKey)?.content,
  );
}

test('FileBrowser opens metadata-backed Wiki despite a missing registry; permissions and host views remain host-owned', async () => {
  const fetch = recordingFetch(({ path, uri }) => {
    if (path.endsWith('/configs'))
      return Promise.resolve(new Response('', { status: 404 }));
    if (path.endsWith('/attrs')) return ok({ attrs: { tags: [] } });
    if (path.endsWith('/stat')) return ok({ isDir: true });
    if (path.endsWith('/search/find')) return ok({ resources: [] });
    if (path.endsWith('/ls'))
      return uri === root
        ? ok([
            { uri: wiki, isDir: true, tags: ['compile_target=true'] },
            { uri: `${root}/wiki-old`, isDir: true },
            { uri: `${root}/plain`, isDir: true },
          ])
        : ok([]);
    return ok('Summary');
  });
  const render = (props = {}) =>
    h(OpenVikingProvider, { fetch }, h(Probe, props));
  const view = await mount(render());
  assert.equal(browser.dashboards.get(wiki).kind, 'wiki');
  assert.equal(browser.dashboards.get(`${root}/plain`), undefined);
  assert.equal(browser.dashboards.get(`${root}/wiki-old`), undefined);
  assert.equal(browser.dashboardError, null);
  await act(async () => browser.actions.openDashboard(wiki));
  await settle();
  assert.equal(
    view.container.querySelector('.ov-wiki-dashboard dd').textContent,
    '0',
  );
  assert.match(view.container.textContent, /No matching conflicts/);
  await view.render(
    render({
      renderDashboard: (dashboard) =>
        h('p', null, `Host view: ${dashboard.uri}`),
    }),
  );
  assert.equal(view.container.textContent, `Host view: ${wiki}`);
  await view.render(render({ kinds: [] }));
  assert.equal(browser.dashboards.size, 0);
  assert.equal(
    browser.previewTabs?.some((tab) => tab.key.startsWith('dashboard:')),
    false,
  );
  assert.equal(view.container.querySelector('.ov-wiki-dashboard'), null);
  await view.unmount();
});

for (const kind of ['wiki', 'experience']) {
  test(`FileBrowser refresh reloads its open ${kind} dashboard`, async () => {
    const currentUri =
      kind === 'wiki'
        ? wiki
        : 'viking://user/alice/memories/experiences/check.md';
    let value = 1;
    let hold = false;
    const delayed = deferred();
    const fetch = recordingFetch(({ path, uri }) => {
      if (path.endsWith('/configs')) return ok({ configs: [] });
      if (path.endsWith('/attrs')) return ok({ attrs: { tags: [] } });
      if (path.endsWith('/stat')) return ok({ isDir: kind === 'wiki' });
      if (path.endsWith('/search/find'))
        return ok({
          resources: Array.from({ length: value }, (_, i) => ({
            uri: `${wiki}/${i}.md`,
            level: 2,
          })),
        });
      if (path.endsWith('/ls'))
        return ok(
          uri === root
            ? [{ uri: wiki, isDir: true, tags: ['compile_target=true'] }]
            : [],
        );
      if (path.endsWith('/outcomes'))
        return hold
          ? delayed.promise
          : ok({
              outcome_distribution: [{ outcome: 'success', count: value }],
            });
      if (path.endsWith('/trajectories'))
        return ok({ items: [], total: 0, has_more: false });
      return ok('Document');
    });
    const view = await mount(
      h(OpenVikingProvider, { fetch }, h(Probe, { currentUri })),
    );
    try {
      assert.equal(fetch.countOf('/api/v1/compile/configs'), 0);
      await act(async () => browser.actions.openDashboard(currentUri));
      await settle();
      assert.equal(
        fetch.countOf('/api/v1/compile/configs'),
        kind === 'wiki' ? 1 : 0,
      );
      assert.equal(browser.dashboardError, null);
      assert.match(
        view.container.textContent,
        kind === 'wiki' ? /1/ : /Task success1/,
      );
      value = 2;
      await act(async () => browser.actions.refresh());
      await settle();
      assert.match(
        view.container.textContent,
        kind === 'wiki' ? /2/ : /Task success2/,
      );
      if (kind === 'experience') {
        hold = true;
        await act(async () => browser.actions.refresh());
        await settle();
        const stale = fetch.calls.findLast((call) =>
          call.path.endsWith('/outcomes'),
        );
        hold = false;
        value = 3;
        await act(async () => browser.actions.refresh());
        await settle();
        assert.equal(stale.init.signal.aborted, true);
        await act(async () =>
          delayed.resolve(
            await ok({
              outcome_distribution: [{ outcome: 'success', count: 99 }],
            }),
          ),
        );
        await settle();
        assert.match(view.container.textContent, /Task success3/);
        assert.doesNotMatch(view.container.textContent, /Task success99/);
      }
    } finally {
      await view.unmount();
    }
  });
}
