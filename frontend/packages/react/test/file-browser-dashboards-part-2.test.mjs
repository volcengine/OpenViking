import {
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
