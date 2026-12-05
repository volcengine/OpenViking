import assert from 'node:assert/strict';
import test from 'node:test';
import { card, click, mountHitl, submit } from './helpers/console-hitl.mjs';

for (const askOutput of [false, true]) {
  const mode = askOutput ? 'selected' : 'inferred';
  test(`without a suggested type, ${mode} Wiki output defaults to the public task directory`, async () => {
    const suggested = 'viking://resources/team_report';
    const recommendations = [
      'viking://resources/notes_wiki',
      'viking://~/resources/notes_wiki',
    ];
    const choices = askOutput
      ? [
          card('compile_output_type', 'Output', {
            options: [{ value: 'wiki', label: 'Wiki' }],
          }),
        ]
      : [];
    const view = await mountHitl([
      card('compile_name', 'Name', { suggested_value: 'notes' }),
      ...choices,
      card('compile_target', 'Target', { suggested_value: suggested }),
      card('compile_skill', 'Skill', {
        candidates: [{ uri: 'viking://agent/skills/llm-wiki', label: 'Wiki' }],
      }),
    ]);
    try {
      await view.start();
      await submit(view);
      if (askOutput) {
        await click(view.container.querySelector('input[value="wiki"]'));
        await submit(view);
      }
      const options = [
        ...view.container.querySelectorAll(
          '.ov-viking-bot__compile-target .ov-viking-bot__interaction-option input[type=radio]',
        ),
      ];
      assert.deepEqual(
        options.map(({ value }) => value),
        recommendations,
      );
      assert.equal(options[0].checked, true);
      assert.equal(options[1].checked, false);
      assert.equal(
        view.props.interaction.request.initialValue,
        recommendations[0],
      );
    } finally {
      await view.unmount();
    }
  });
}
