import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fixture,
  tree,
  mount,
  rootUri,
  openAction,
  act,
  settle,
  ok,
  button,
} from './helpers/preview-native-dom.mjs';

test('file download and directory export use their native endpoints', async () => {
  const uri = `${rootUri}/doc.md`;
  const directory = `${rootUri}/folder.with.dots`;
  const fetch = fixture(uri, false, (call) => {
    if (call.path.endsWith('/fs/ls'))
      return ok(
        call.uri === rootUri ? [{ uri }, { uri: directory, isDir: true }] : [],
      );
    if (call.path.endsWith('/content/download'))
      return Promise.resolve(new Response('original bytes'));
    if (call.path.endsWith('/pack/export'))
      return Promise.resolve(new Response(new Uint8Array([80, 75, 3, 4])));
  });
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const originalClick = window.HTMLAnchorElement.prototype.click;
  const blobs = [];
  const names = [];
  URL.createObjectURL = (blob) => {
    blobs.push(blob);
    return 'blob:download';
  };
  URL.revokeObjectURL = () => {};
  window.HTMLAnchorElement.prototype.click = function () {
    names.push(this.download);
  };
  const view = await mount(tree(fetch, uri));
  try {
    await openAction('Download');
    await view.render(
      tree(fetch, directory, { previewActions: { exportPackEnabled: true } }),
    );
    await openAction('Export .ovpack');
    assert.equal(await blobs[0].text(), 'original bytes');
    assert.deepEqual(
      [...new Uint8Array(await blobs[1].arrayBuffer())],
      [80, 75, 3, 4],
    );
    assert.deepEqual(names, ['doc.md', 'folder.with.dots.ovpack']);
    const pack = fetch.calls.find((call) => call.path.endsWith('/pack/export'));
    assert.equal(pack.init.method, 'POST');
    assert.deepEqual(pack.body, { uri: directory });
  } finally {
    await view.unmount();
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
    window.HTMLAnchorElement.prototype.click = originalClick;
  }
});

test('changing account aborts an in-flight download and never saves its late response', async () => {
  const uri = `${rootUri}/doc.md`;
  let resolve;
  let saves = 0;
  const fetch = fixture(uri, false, (call) =>
    call.path.endsWith('/content/download')
      ? new Promise((done) => {
          resolve = done;
        })
      : undefined,
  );
  const originalCreate = URL.createObjectURL;
  URL.createObjectURL = () => {
    saves++;
    return 'blob:late';
  };
  const view = await mount(tree(fetch, uri, {}, { accountId: 'a' }));
  try {
    // Don't wait for the pending action to settle before switching accounts.
    const more = document.querySelector('[aria-haspopup="menu"]');
    await act(async () => more.click());
    const item = [...document.querySelectorAll('[role="menuitem"]')].find(
      (node) => node.textContent.trim() === 'Download',
    );
    await act(async () => item.click());
    await settle();
    const call = fetch.calls.find((entry) =>
      entry.path.endsWith('/content/download'),
    );
    await view.render(tree(fetch, uri, {}, { accountId: 'b' }));
    assert.equal(call.init.signal.aborted, true);
    await act(async () => resolve(new Response('late bytes')));
    await settle();
    assert.equal(saves, 0);
  } finally {
    await view.unmount();
    URL.createObjectURL = originalCreate;
  }
});

test('previews imported SVG bytes stored under a PNG extension', async () => {
  const uri = `${rootUri}/imported.png`;
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>';
  const fetch = fixture(uri, false, (call) => {
    if (call.path.endsWith('/content/download'))
      return new Response(svg, {
        headers: { 'Content-Type': 'application/octet-stream' },
      });
  });
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const blobs = [];
  URL.createObjectURL = (blob) => {
    blobs.push(blob);
    return 'blob:preview';
  };
  URL.revokeObjectURL = () => {};
  const view = await mount(tree(fetch, uri));
  try {
    assert.equal(blobs[0]?.type, 'image/svg+xml');
    assert.equal(await blobs[0].text(), svg);
  } finally {
    await view.unmount();
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  }
});

test('image lightbox navigates only sibling images with buttons and keyboard', async () => {
  const first = `${rootUri}/a.png`;
  const second = `${rootUri}/b.png`;
  const fetch = fixture(first, false, (call) => {
    if (call.path.endsWith('/fs/ls') && call.uri === rootUri) {
      return ok([
        { uri: first },
        { uri: `${rootUri}/notes.md` },
        { uri: second },
      ]);
    }
    if (call.path.endsWith('/content/download')) {
      return new Response('image bytes', {
        headers: { 'Content-Type': 'image/png' },
      });
    }
  });
  const view = await mount(tree(fetch, first));
  try {
    const dialog = document.querySelector(
      'dialog.ov-file-preview__image-dialog',
    );
    // jsdom does not implement the native dialog API.
    dialog.showModal = () => {
      dialog.open = true;
    };
    dialog.close = () => {
      dialog.open = false;
      dialog.dispatchEvent(new window.Event('close'));
    };
    const click = async (node) => {
      await act(async () => node.click());
      await settle();
    };
    const previous = () =>
      dialog.querySelector('button[aria-label="Previous image"]');
    const next = () => dialog.querySelector('button[aria-label="Next image"]');
    await click(
      document.querySelector('button[aria-label="Enlarge image: a.png"]'),
    );
    assert.equal(dialog.querySelector('img').alt, 'a.png');
    assert.equal(previous().getAttribute('aria-disabled'), 'true');
    next().focus();
    await click(next());
    assert.equal(dialog.querySelector('img').alt, 'b.png');
    assert.ok(document.activeElement === next());
    assert.equal(next().getAttribute('aria-disabled'), 'true');
    await act(async () =>
      dialog.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'ArrowLeft',
          bubbles: true,
        }),
      ),
    );
    await settle();
    assert.equal(dialog.querySelector('img').alt, 'a.png');
    assert.deepEqual(
      fetch.calls
        .filter((call) => call.path.endsWith('/content/download'))
        .map((call) => call.uri),
      [first, second],
    );
    await click(dialog.querySelector('button[aria-label="Close preview"]'));
    assert.equal(dialog.open, false);
    await click(
      document.querySelector('button[aria-label="Enlarge image: a.png"]'),
    );
    assert.equal(dialog.querySelector('img').alt, 'a.png');
  } finally {
    await view.unmount();
  }
});
