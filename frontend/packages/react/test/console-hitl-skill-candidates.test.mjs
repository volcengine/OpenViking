import assert from 'node:assert/strict';
import test from 'node:test';
import {
  card,
  click,
  mountHitl,
  settle,
  submit,
} from './helpers/console-hitl.mjs';

test('the Skill tree applies the selected candidate URI', async () => {
  const skills = [
    'viking://system/skills/wiki/SKILL.md',
    'viking://system/skills/report/SKILL.md',
    'viking://system/skills/import/SKILL.md',
    'viking://system/skills/custom/SKILL.md',
  ];
  const view = await mountHitl(
    [
      card('compile_skill', 'Skill', {
        candidates: skills.map((uri, index) => ({
          uri,
          label: `Skill ${index + 1}`,
        })),
      }),
    ],
    {
      fetch: async (input) => {
        const url = new URL(input);
        return Response.json({
          status: 'ok',
          result: url.pathname.endsWith('/stat')
            ? { uri: url.searchParams.get('uri'), isDir: false }
            : [{ uri: skills[1], isDir: false }],
        });
      },
    },
  );
  try {
    await view.start();
    const trigger = view.container.querySelector(
      '.ov-viking-bot__compile-skill button',
    );
    await click(trigger);
    await settle();
    const picker = document.querySelector('.ov-viking-bot__skill-picker');
    await click(
      picker.querySelector('[role="treeitem"][aria-label="SKILL.md"]'),
    );
    await click(
      picker.querySelector('.ov-context-picker__actions button:last-child'),
    );
    await view.rerender({ language: 'en-US' });
    assert.equal(trigger.textContent, 'viking://system/.../SKILL.md');
    await submit(view);
    assert.equal(JSON.parse(view.requests[1].text).answers[0].value, skills[1]);
  } finally {
    await view.unmount();
  }
});
