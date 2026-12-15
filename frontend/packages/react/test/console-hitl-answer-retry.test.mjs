import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';

import {
  card,
  initHitlI18n,
  mountHitl,
  input,
  submit,
  settle,
} from './helpers/console-hitl.mjs';

beforeEach(() => initHitlI18n('zh'));

for (const terminal of ['interrupted', 'truncated']) {
  test(`${terminal} streams never activate HITL`, async () => {
    const view = await mountHitl([card('compile_name', 'Name')], { terminal });
    try {
      await view.start();
      assert.equal(view.props.interaction, undefined);
    } finally {
      await view.unmount();
    }
  });
}

test('failed answer send retains the draft, clears errors on change and permits retry', async () => {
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
