import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement as h } from 'react';
import { OpenVikingProvider } from '@openviking/react/client';
import { FileBrowser } from '@openviking/react/modules/file-browser';
import { mount, ok, recordingFetch, settle } from './helpers/module-dom.mjs';

const root = 'viking://resources';
for (const [status, code, folder, missing] of [
  [404, 'NOT_FOUND', false, true],
  [404, 'HTTP_404', false, true],
  [403, 'PERMISSION_DENIED', false, false],
  [503, 'UNAVAILABLE', false, false],
  [404, 'NOT_FOUND', true, false],
]) {
  test(`preview ${code} emits a single missing-file intent only for the active file (directory=${folder})`, async () => {
    const uri = root + '/article',
      events = [];
    const fetch = recordingFetch((call) => {
      if (call.path.endsWith('/ls'))
        return ok(call.uri === root ? [{ uri, isDir: folder }] : []);
      if (call.path.endsWith('/stat')) return ok({ isDir: folder });
      if (call.path.startsWith('/api/v1/content/'))
        return Response.json(
          { status: 'error', error: { code, message: 'fixture-unavailable' } },
          { status },
        );
      return ok({});
    });
    const render = () =>
      h(
        OpenVikingProvider,
        { fetch },
        h(FileBrowser, {
          uri,
          rootUri: root,
          slots: { dashboard: null },
          onNavigate: (x) => events.push(x),
        }),
      );
    const view = await mount(render());
    try {
      await settle();
      await view.render(render());
      await settle();
      assert.ok(
        fetch.calls.some((c) =>
          c.path.endsWith(folder ? '/abstract' : '/read'),
        ),
      );
      assert.deepEqual(events, missing ? [{ kind: 'missing', uri }] : []);
    } finally {
      await view.unmount();
    }
  });
}

test('null dashboard skips board discovery for a tagged directory and supports re-enabling', async () => {
  const uri = root + '/wiki';
  const fetch = recordingFetch((call) => {
    if (call.path.endsWith('/ls'))
      return ok(
        call.uri === root
          ? [{ uri, isDir: true, tags: ['compile_target=true'] }]
          : [],
      );
    if (call.path.endsWith('/stat')) return ok({ isDir: true });
    if (call.path.endsWith('/attrs'))
      return ok({ attrs: { tags: ['compile_target=true'] } });
    return ok('sample');
  });
  const render = (disabled) =>
    h(
      OpenVikingProvider,
      { fetch },
      h(FileBrowser, {
        rootUri: root,
        uri,
        onNavigate: () => {},
        slots: disabled ? { dashboard: null } : undefined,
      }),
    );
  const view = await mount(render(true));
  try {
    await settle();
    assert.ok(fetch.calls.some((c) => c.path.endsWith('/abstract')));
    assert.ok(
      !fetch.calls.some(
        (c) =>
          c.path.endsWith('/attrs') ||
          c.path.includes('/compile/') ||
          c.path.includes('/search/'),
      ),
    );
    assert.equal(
      view.container.querySelector('.ov-file-browser__dashboard'),
      null,
    );
    await view.render(render(false));
    await settle();
    assert.ok(view.container.querySelector('.ov-file-browser__dashboard'));
    await view.render(render(true));
    await settle();
    assert.equal(
      view.container.querySelector('.ov-file-browser__dashboard'),
      null,
    );
  } finally {
    await view.unmount();
  }
});

for (const [status, code, clears] of [
  [503, 'UNAVAILABLE', false],
  [403, 'PERMISSION_DENIED', false],
  [404, 'NOT_FOUND', true],
]) {
  test(`unknown resource stat ${status} followed by missing body preserves uncertain selection`, async () => {
    const uri = root + '/late',
      events = [];
    let finish;
    const delayed = new Promise((resolve) => {
      finish = resolve;
    });
    const fetch = recordingFetch((call) => {
      if (call.path.endsWith('/ls')) return delayed;
      if (call.path.endsWith('/stat'))
        return Response.json(
          { status: 'error', error: { code, message: 'fixture-stat' } },
          { status },
        );
      if (call.path.endsWith('/read'))
        return Response.json(
          {
            status: 'error',
            error: { code: 'NOT_FOUND', message: 'fixture-body' },
          },
          { status: 404 },
        );
      return ok({});
    });
    const view = await mount(
      h(
        OpenVikingProvider,
        { fetch },
        h(FileBrowser, {
          uri,
          rootUri: root,
          slots: { dashboard: null },
          onNavigate: (x) => events.push(x),
        }),
      ),
    );
    try {
      await settle();
      assert.ok(fetch.calls.some((x) => x.path.endsWith('/read')));
      assert.deepEqual(events, clears ? [{ kind: 'missing', uri }] : []);
    } finally {
      finish(ok([]));
      await view.unmount();
    }
  });
}
