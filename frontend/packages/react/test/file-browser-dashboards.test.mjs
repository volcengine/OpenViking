import {
  BrowserProvider,
  FileBrowser,
  OpenVikingProvider,
  Probe,
  act,
  assert,
  browser,
  deferred,
  h,
  mount,
  ok,
  recordingFetch,
  root,
  settle,
  test,
  wiki,
} from './file-browser-dashboards-fixture.mjs';

test('Wiki dashboard requires edit or manage access to the shared resource, including direct navigation', async () => {
  const sharedRoot = 'viking://resources';
  const target = `${sharedRoot}/team-experiences`;
  const directLink = `${target}/`;
  for (const access of ['read', 'write', 'manage']) {
    const permission = deferred();
    const checkedUris = [];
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
      if (path.endsWith('/stat')) {
        if (uri === target) {
          checkedUris.push(uri);
          return permission.promise.then((level) =>
            ok({ uri, isDir: true, access: level }),
          );
        }
        return ok({ uri, isDir: true, access });
      }
      if (path.endsWith('/attrs')) {
        return ok({ uri: target, attrs: { tags: ['compile_target=true'] } });
      }
      if (path.endsWith('/configs')) return ok({ configs: [] });
      return ok('Summary');
    });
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
          },
          slots: {
            dashboard: () => h('p', null, 'Conflict dashboard content'),
          },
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
      renderDashboard: ({ dashboard }) =>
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
