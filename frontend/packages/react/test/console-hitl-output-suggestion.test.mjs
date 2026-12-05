import assert from 'node:assert/strict';
import test from 'node:test';
import {
  initHitlI18n,
  card,
  click,
  customizeHitl,
  mountHitl,
  submit,
} from './helpers/console-hitl.mjs';

test('an explicit output suggestion is selected only when present and a different answer refreshes the target', async () => {
  const options = [
    { value: 'wiki', label: 'Wiki' },
    { value: 'report', label: 'Report' },
  ];
  const target = 'viking://resources/team_report';
  const group = [
    card('compile_target', 'Target', { suggested_value: target }),
    card('compile_name', 'Name', { suggested_value: 'notes' }),
    card('compile_output_type', 'Output', { options, suggested_value: 'wiki' }),
  ];
  for (const output of ['wiki', 'report']) {
    const view = await mountHitl(group);
    const radio = (value) =>
      view.container.querySelector(`input[value="${value}"]`);
    try {
      await view.start();
      await customizeHitl(view);
      await submit(view);
      assert.equal(radio('wiki').checked, true);
      await click(radio(output));
      await submit(view);
      const expected = `viking://resources/notes_${output}`;
      assert.equal(view.props.interaction.request.initialValue, expected);
    } finally {
      await view.unmount();
    }
  }

  const invalid = await mountHitl([
    card('compile_output_type', 'Output', {
      options,
      suggested_value: 'not-offered',
    }),
  ]);
  try {
    await invalid.start();
    assert.equal(
      invalid.container.querySelectorAll('input[type=radio]:checked').length,
      0,
    );
  } finally {
    await invalid.unmount();
  }
});

test('the English Wiki task name can be submitted without editing', async () => {
  await initHitlI18n('en');
  const view = await mountHitl(
    [
      card('compile_output_type', 'Output', {
        options: [{ value: 'wiki', label: 'Wiki' }],
        suggested_value: 'wiki',
      }),
      card('compile_name', 'Name'),
      card('compile_instruction', 'Instruction'),
    ],
    { locale: 'en-US' },
  );
  try {
    await view.start();
    await submit(view);
    assert.equal(
      view.props.interaction.request.initialValue,
      'Wiki-organization',
    );
    await submit(view);
    assert.equal(view.props.interaction.index, 2);
  } finally {
    await view.unmount();
  }
});
