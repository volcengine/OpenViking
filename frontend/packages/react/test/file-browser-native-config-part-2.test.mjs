import {
  act,
  assert,
  config,
  fixture,
  mount,
  ok,
  openAction,
  target,
  test,
  tree,
} from './file-browser-native-config-fixture.mjs';

test('nearer target metadata wins over a catalog ancestor for configuration', async () => {
  const uri = `${target}/nested`;
  const fetch = fixture(
    uri,
    true,
    (call) => {
      if (call.path.endsWith('/fs/attrs') && call.uri === uri)
        return ok({ attrs: { tags: ['compile_target=true'] } });
      if (call.path.endsWith('/compile/config'))
        return ok({ ...config, to: uri });
    },
    [{ to: target }],
  );
  const view = await mount(tree(fetch, uri));
  try {
    await openAction('Compile configuration');
    assert.equal(
      fetch.calls.find((call) => call.path.endsWith('/compile/config')).query
        .to,
      uri,
    );
  } finally {
    await view.unmount();
  }
});

test('read-only compile paths and instructions expose their complete text through keyboard tooltips', async () => {
  const fetch = fixture(
    target,
    true,
    (call) => (call.path.endsWith('/compile/config') ? ok(config) : undefined),
    [{ to: target }],
  );
  const view = await mount(tree(fetch, target, { readOnly: true }));
  try {
    await openAction('Compile configuration');
    const values = [
      ...document.querySelectorAll('.ov-compile-config__value[tabindex="0"]'),
    ];
    const expected = [config.from[0], target, config.skill, config.instruction];
    assert.equal(values.length, expected.length);
    for (const [index, value] of values.entries()) {
      await act(() => value.focus());
      await act(() => new Promise((resolve) => setTimeout(resolve, 350)));
      assert.ok(
        [...document.querySelectorAll('[role="tooltip"]')].some(
          (tooltip) => tooltip.textContent === expected[index],
        ),
        `Focusing the row reveals ${expected[index]}`,
      );
    }
    assert.equal(fetch.countOf('/api/v1/compile/config/update'), 0);
  } finally {
    await view.unmount();
  }
});
