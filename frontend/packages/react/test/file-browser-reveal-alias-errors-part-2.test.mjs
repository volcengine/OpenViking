import {
  act,
  alias,
  assert,
  browser,
  capture,
  delay,
  home,
  ok,
  openCanonical,
  test,
} from './file-browser-reveal-alias-errors-fixture.mjs';

// The alias is unknown on the first click, and the predicate that decides whether a target
// is inside the root captured its home before awaiting. The value the lookup returns has to
// take part in that same comparison, otherwise the first click is rejected as out-of-root.
//
// 首次点击时别名尚未解析，而判断目标是否在根内的谓词在 await 之前就捕获了 home。查询
// 返回的值必须参与同一次比较，否则首次点击会被判成根外。

test('a malformed stat does not count as an unsupported lookup', async () => {
  const { view, handle } = await browser(() => ok({ isDir: true }));
  try {
    assert.match(
      (await openCanonical(handle)).error.message,
      /Invalid home directory stat/,
    );
  } finally {
    await view.unmount();
  }
});

for (const mode of ['tree selection', 'caller timeout']) {
  test(`${mode} settles navigation while host identity is still pending`, async () => {
    const controller = new AbortController();
    const identity = Promise.withResolvers();
    let blockIdentity = false;
    let waitingForIdentity = false;
    const { view, handle } = await browser(home, {
      accountId: () => {
        if (!blockIdentity) return 'demo';
        waitingForIdentity = true;
        return identity.promise;
      },
      signal: controller.signal,
    });
    try {
      blockIdentity = true;
      let pending;
      await act(async () => {
        pending = capture(handle, 'viking://user/default/resources/other.png');
      });
      assert.equal(waitingForIdentity, true);
      const timeout = new DOMException('Navigation timed out', 'TimeoutError');
      const row = view.container.querySelector(
        `[data-file-tree-row-id="${alias}"]`,
      );
      await act(async () => {
        if (mode === 'caller timeout') {
          controller.abort(timeout);
        } else {
          assert.ok(row);
          row.click();
        }
      });
      const result = await Promise.race([pending, delay(250)]);
      assert.ok(result, 'navigation did not settle before identity resolved');
      if (mode === 'caller timeout') {
        assert.equal(result.error, timeout);
      } else {
        assert.equal(row.getAttribute('aria-selected'), 'true');
        assert.equal(result.result, false);
      }
    } finally {
      identity.resolve('demo');
      await view.unmount();
    }
  });
}

for (const mode of ['tree selection', 'caller timeout']) {
  test(`${mode} settles navigation while host identity is still pending`, async () => {
    const controller = new AbortController();
    const identity = Promise.withResolvers();
    let blockIdentity = false;
    let waitingForIdentity = false;
    const { view, handle } = await browser(home, {
      accountId: () => {
        if (!blockIdentity) return 'demo';
        waitingForIdentity = true;
        return identity.promise;
      },
      signal: controller.signal,
    });
    try {
      blockIdentity = true;
      let pending;
      await act(async () => {
        pending = capture(handle, 'viking://user/default/resources/other.png');
      });
      assert.equal(waitingForIdentity, true);
      const timeout = new DOMException('Navigation timed out', 'TimeoutError');
      const row = view.container.querySelector(
        `[data-file-tree-row-id="${alias}"]`,
      );
      await act(async () => {
        if (mode === 'caller timeout') {
          controller.abort(timeout);
        } else {
          assert.ok(row);
          row.click();
        }
      });
      const result = await Promise.race([pending, delay(250)]);
      assert.ok(result, 'navigation did not settle before identity resolved');
      if (mode === 'caller timeout') {
        assert.equal(result.error, timeout);
      } else {
        assert.equal(row.getAttribute('aria-selected'), 'true');
        assert.equal(result.result, false);
      }
    } finally {
      identity.resolve('demo');
      await view.unmount();
    }
  });
}
