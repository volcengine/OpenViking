import assert from 'node:assert/strict';
import test from 'node:test';
import { ok, recordingFetch } from './helpers/module-dom.mjs';
import {
  initHitlI18n,
  card,
  click,
  input,
  mountHitl,
  settle,
  submit,
} from './helpers/console-hitl.mjs';

test('output directory suggestions and receipts display Chinese path names while submitting the original URI', async (t) => {
  await initHitlI18n('en');
  t.after(() => initHitlI18n('zh'));
  const uri = 'viking://resources/%E4%B8%AD%E6%96%87%252F_wiki';
  const label = 'viking://resources/中文%252F_wiki';
  const fetch = recordingFetch(({ path, uri }) =>
    path === '/api/v1/fs/ls'
      ? ok([{ uri: 'viking://system/skills/llm-wiki/SKILL.md', isDir: false }])
      : ok({ uri, isDir: true }),
  );
  // A skill card with several candidates and no suggestion has no default, which keeps
  // the group on the step-by-step path; it is asked after the destination.
  const view = await mountHitl(
    [
      card('compile_target', 'Target', { suggested_value: uri }),
      card('compile_skill', 'Skill', {
        candidates: [
          { uri: 'viking://system/skills/llm-wiki', label: 'Wiki' },
          { uri: 'viking://system/skills/report', label: 'Report' },
        ],
      }),
    ],
    { fetch },
  );
  try {
    await view.start();
    assert.equal(
      view.container.querySelector('.ov-viking-bot__interaction-path')
        .textContent,
      `Save to ${label}`,
    );
    assert.equal(view.props.interaction.request.initialValue, uri);
    await submit(view);
    await settle();
    assert.equal(fetch.calls[0].uri, uri);
    // The destination is answered; the skill is still open, so nothing is sent yet.
    assert.equal(view.requests.length, 1);
    await click(
      view.container.querySelector('.ov-viking-bot__compile-skill button'),
    );
    await settle();
    const picker = document.querySelector('.ov-viking-bot__skill-picker');
    await click(picker.querySelector('[role=treeitem][aria-label="SKILL.md"]'));
    await click(
      picker.querySelector('.ov-context-picker__actions button:last-child'),
    );
    await submit(view);
    await settle();
    assert.equal(view.requests.length, 2);
    assert.equal(JSON.parse(view.requests[1].text).answers[0].value, uri);
    const receipt = view.props.messages.find(
      (message) => message.answerSummary,
    );
    assert.deepEqual(receipt?.answerSummary, [
      { label: 'Target', value: label },
      { label: 'Skill', value: 'Wiki' },
    ]);
  } finally {
    await view.unmount();
  }
});

for (const output of ['wiki', 'markdown']) {
  test(`${output} recommends public and personal task directories, defaults to the first and retains a manual selection`, async () => {
    const suffix = output === 'wiki' ? 'wiki' : 'daily_report';
    const publicUri = `viking://resources/研发周报_${suffix}`;
    const personalUri = `viking://user/alice@example.com/resources/研发周报_${suffix}`;
    const view = await mountHitl(
      [
        card('compile_name', 'Name'),
        card('compile_output_type', 'Output', {
          options: [{ value: output, label: output }],
        }),
        card('compile_target', 'Target', {
          suggested_value: 'viking://resources/研发周报_report',
        }),
        card('compile_instruction', 'Instruction'),
      ],
      {
        requestOptions: { userId: 'alice@example.com' },
        fetch: recordingFetch(({ uri }) =>
          ok({ uri, isDir: true, access: 'manage' }),
        ),
      },
    );
    try {
      await view.start();
      await input(view.container.querySelector('[name=answer]'), '研发周报');
      await submit(view);
      await click(view.container.querySelector(`input[value="${output}"]`));
      await submit(view);
      const radios = () => [
        ...view.container.querySelectorAll(
          '.ov-viking-bot__compile-target input[type=radio]',
        ),
      ];
      assert.deepEqual(
        radios().map(({ value }) => value),
        [publicUri, personalUri],
      );
      assert.equal(view.props.interaction.request.initialValue, publicUri);
      assert.equal(radios()[0].checked, true);
      await click(radios()[1]);
      await submit(view);
      await settle();
      assert.equal(view.props.interaction.request.question, '填写补充要求');
      await click(
        [...view.container.querySelectorAll('button')].find(
          ({ textContent }) => textContent === '上一步',
        ),
      );
      assert.equal(view.props.interaction.request.initialValue, personalUri);
      assert.equal(radios()[1].checked, true);
    } finally {
      await view.unmount();
    }
  });
}

test('generated suggestions reuse an existing encoded target with the same readable name', async () => {
  const existing =
    'viking://resources/%E7%A0%94%E5%8F%91%E5%91%A8%E6%8A%A5_wiki';
  const view = await mountHitl([
    card('compile_name', 'Name'),
    card('compile_output_type', 'Output', {
      options: [{ value: 'wiki', label: 'Wiki' }],
    }),
    card('compile_target', 'Target', { suggested_value: existing }),
  ]);
  try {
    await view.start();
    await input(view.container.querySelector('[name=answer]'), '研发周报');
    await submit(view);
    await click(view.container.querySelector('input[value=wiki]'));
    await submit(view);
    assert.equal(view.props.interaction.request.initialValue, existing);
  } finally {
    await view.unmount();
  }
});

test('generated suggestions reuse a current-user alias for an existing encoded target', async () => {
  const existing =
    'viking://~/resources/%E7%A0%94%E5%8F%91%E5%91%A8%E6%8A%A5_wiki';
  const view = await mountHitl(
    [
      card('compile_name', 'Name'),
      card('compile_output_type', 'Output', {
        options: [{ value: 'wiki', label: 'Wiki' }],
      }),
      card('compile_target', 'Target', { suggested_value: existing }),
    ],
    { requestOptions: { userId: 'alice@example.com' } },
  );
  try {
    await view.start();
    await input(view.container.querySelector('[name=answer]'), '研发周报');
    await submit(view);
    await click(view.container.querySelector('input[value=wiki]'));
    await submit(view);
    assert.equal(
      view.props.interaction.request.initialValue,
      'viking://resources/研发周报_wiki',
    );
    const radios = [
      ...view.container.querySelectorAll(
        '.ov-viking-bot__compile-target input[type=radio]',
      ),
    ];
    assert.deepEqual(
      radios.map(({ value }) => value),
      ['viking://resources/研发周报_wiki', existing],
    );
    assert.equal(radios[0].checked, true);
  } finally {
    await view.unmount();
  }
});
