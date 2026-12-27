import {
  assert,
  card,
  initHitlI18n,
  input,
  mountHitl,
  settle,
  submit,
  test,
} from './console-hitl-fixture.mjs';

test('failed answer send retains the draft, clears errors on change and permits retry', async () => {
  await initHitlI18n('zh');
  let fail = true;
  const view = await mountHitl([card('compile_name', 'Name')], {
    onAnswer: async () => {
      if (fail) throw new Error('Offline');
    },
  });
  try {
    await view.start();
    await input(view.container.querySelector('[name=answer]'), 'Draft');
    await submit(view);
    await settle();
    assert.equal(view.container.querySelector('[name=answer]').value, 'Draft');
    assert.match(view.container.textContent, /提交失败/);
    await input(view.container.querySelector('[name=answer]'), 'Updated');
    assert.doesNotMatch(view.container.textContent, /提交失败/);
    fail = false;
    await submit(view);
    await settle();
    assert.equal(view.props.interaction, undefined);
    assert.equal(
      JSON.parse(view.requests.at(-1).text).answers[0].value,
      'Updated',
    );
  } finally {
    await view.unmount();
  }
});
