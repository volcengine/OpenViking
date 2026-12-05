import assert from 'node:assert/strict';
import test from 'node:test';
import {
  card,
  click,
  customizeHitl,
  directoryFetch,
  initHitlI18n,
  mountHitl,
  submit,
} from './helpers/console-hitl.mjs';

const outputType = card('compile_output_type', 'Output type', {
  options: [
    { value: 'wiki', label: 'Wiki' },
    { value: 'markdown', label: 'Markdown' },
  ],
});
const schedule = card('compile_schedule', 'Schedule');

test('a supported report skill leaves an explicit output question for the user', async () => {
  await initHitlI18n('zh');
  const skillUri = 'viking://system/skills/daily-report/SKILL.md';
  const view = await mountHitl([
    outputType,
    card('compile_skill', 'Skill', {
      candidates: [{ uri: skillUri, label: 'Daily Report' }],
    }),
    schedule,
  ]);
  try {
    await view.start();
    assert.equal(view.props.interaction.request.kind, 'choice');
    assert.equal(
      view.container.querySelector('input[value=markdown]').checked,
      false,
    );
    assert.equal(
      view.container.querySelector('[aria-current=step]').textContent,
      '1/3',
    );
    assert.equal(
      view.container.querySelector('button[type=submit]').textContent,
      '下一步',
    );
    await click(view.container.querySelector('input[value=markdown]'));
    await submit(view);
    assert.equal(
      view.container.querySelector('[aria-current=step]').textContent,
      '2/3',
    );
    await click(view.container.querySelector(`input[value="${skillUri}"]`));
    await submit(view);
    assert.equal(view.props.interaction.request.kind, 'schedule');
    assert.equal(
      view.container.querySelector('button[type=submit]').textContent,
      '提交',
    );
    assert.equal(
      view.container.querySelector('input[value=none]').checked,
      true,
    );
    await submit(view);
    assert.deepEqual(
      JSON.parse(view.requests[1].text).answers.map(({ value }) => value),
      ['markdown', skillUri, { frequency: 'disabled' }],
    );
  } finally {
    await view.unmount();
  }
});

test('a localized quick-input prompt without a known skill still asks for the output type', async () => {
  const view = await mountHitl([outputType, schedule], {
    prompt: '基于选中的目录生成日报，并设置定时更新',
  });
  try {
    await view.start();
    assert.equal(view.props.interaction.request.kind, 'choice');
    assert.deepEqual(
      view.props.interaction.request.options.map(({ value }) => value),
      ['wiki', 'markdown'],
    );
    assert.equal(view.requests.length, 1);
  } finally {
    await view.unmount();
  }
});

test('a sole recommended skill is preselected on the card', async () => {
  const skill = 'viking://system/skills/wiki/SKILL.md';
  // An output type with several options and no suggestion has no default, which keeps
  // the group on the step-by-step path; it is asked after the skill.
  const view = await mountHitl(
    [
      card('compile_skill', 'Skill', {
        candidates: [{ uri: skill, label: 'Wiki' }],
      }),
    ],
    { fetch: directoryFetch([], (uri) => ({ uri, isDir: false })) },
  );
  try {
    await view.start();
    await customizeHitl(view);
    const trigger = view.container.querySelector(
      '.ov-viking-bot__compile-skill button',
    );
    assert.equal(trigger.textContent, 'viking://system/.../SKILL.md');
    assert.equal(document.querySelector('.ov-context-picker'), null);
    assert.equal(
      view.container.querySelector('button[type="submit"]').disabled,
      false,
    );
    await submit(view);
    assert.equal(JSON.parse(view.requests[1].text).answers[0].value, skill);
  } finally {
    await view.unmount();
  }
});

test('the Skill picker keeps the suggested selection without shortcut buttons', async () => {
  const skills = [
    'viking://system/skills/wiki/SKILL.md',
    'viking://system/skills/report/SKILL.md',
    'viking://system/skills/import/SKILL.md',
    'viking://system/skills/custom/SKILL.md',
  ];
  const view = await mountHitl(
    [
      card('compile_skill', 'Skill', {
        suggested_value: skills[1],
        candidates: skills.map((uri, index) => ({
          uri,
          label: `Skill ${index + 1}`,
        })),
      }),
    ],
    { fetch: directoryFetch([], (uri) => ({ uri, isDir: false })) },
  );
  try {
    await view.start();
    await customizeHitl(view);
    const trigger = view.container.querySelector(
      '.ov-viking-bot__compile-skill button',
    );
    await click(trigger);
    const picker = document.querySelector('.ov-context-picker');
    assert.equal(
      picker.querySelector('.ov-viking-bot__compile-target-recommendations'),
      null,
    );
    assert.match(
      picker.querySelector('.ov-context-picker__selection').textContent,
      /report\/SKILL.md/,
    );
    await click(
      picker.querySelector('.ov-context-picker__actions button:first-child'),
    );
    assert.equal(trigger.textContent, 'viking://system/.../SKILL.md');
    await submit(view);
    assert.equal(JSON.parse(view.requests[1].text).answers[0].value, skills[1]);
  } finally {
    await view.unmount();
  }
});
