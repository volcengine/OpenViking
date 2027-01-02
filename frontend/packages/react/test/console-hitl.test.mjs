import {
  act,
  assert,
  card,
  changeHitlLanguage,
  click,
  initHitlI18n,
  input,
  mountHitl,
  ok,
  recordingFetch,
  settle,
  submit,
  test,
} from './console-hitl-fixture.mjs';
import {
  formatCompileWallClockTime,
  formatUtcOffsetLabel,
  utcCompileScheduleToLocal,
} from '@openviking/react/client';

test('HITL waits for completion, validates each card and sends one ordered response', async () => {
  await initHitlI18n('zh');
  let complete;
  const gate = new Promise((resolve) => {
    complete = resolve;
  });
  const view = await mountHitl(
    [
      card('compile_name', '名称'),
      card('compile_output_type', '产物', {
        options: [{ value: 'wiki', label: '知识库' }],
      }),
      card('compile_source', '来源', { suggested_values: [] }),
      card('compile_target', '目录', {
        suggested_value: 'viking://resources/output',
      }),
      card('compile_skill', 'Skill', {
        candidates: [{ uri: 'viking://skills/wiki', label: 'Wiki Skill' }],
      }),
      card('compile_instruction', '补充', { current_value: 'Keep citations' }),
      card('compile_schedule', '定时', {
        initial_value: {
          frequency: 'weekly',
          time: '12:27',
          weekday: 'wednesday',
        },
      }),
    ],
    {
      gate,
      fetch: recordingFetch(({ path, uri }) => {
        if (path === '/api/v1/fs/stat')
          return uri === 'viking://resources/output'
            ? Promise.resolve(new Response(null, { status: 404 }))
            : ok({ uri, isDir: true });
        assert.equal(path, '/api/v1/fs/ls');
        return ok([
          { uri: 'viking://resources/a', isDir: true },
          { uri: 'viking://resources/b', isDir: true },
          { uri: 'viking://resources/ignored.md', isDir: false },
        ]);
      }),
      hitl: {
        cards: {
          compile_name: {
            fields: {
              value: {
                validate: async (value) =>
                  value === 'reserved' ? '名称已使用' : undefined,
              },
            },
          },
        },
      },
    },
  );
  try {
    await view.start();
    assert.equal(view.container.querySelector('form'), null);
    await act(async () => complete());
    await settle();
    let field = view.container.querySelector('[name=answer]');
    await input(field, 'reserved');
    await submit(view);
    assert.match(view.container.textContent, /名称已使用/);
    assert.equal(field.getAttribute('aria-invalid'), 'true');
    await input(field, 'My-Wiki');
    assert.equal(field.hasAttribute('aria-invalid'), false);
    await submit(view);
    await click(view.container.querySelector('input[value=wiki]'));
    await submit(view);
    assert.equal(view.container.querySelector('[name=answer]'), null);
    await click(
      view.container.querySelector(
        '.ov-viking-bot__compile-source [aria-haspopup="dialog"]',
      ),
    );
    await settle();
    const picker = document.querySelector('.ov-context-picker');
    assert.ok(picker);
    assert.equal(picker.querySelector('[aria-label="ignored.md"]'), null);
    await click(picker.querySelector('[role=treeitem][aria-label=a] input'));
    await click(picker.querySelector('[role=treeitem][aria-label=b] input'));
    await click(
      picker.querySelector('.ov-context-picker__actions button:last-child'),
    );
    assert.equal(
      view.container.querySelector('.ov-viking-bot__compile-source-tag')
        .textContent,
      'viking://resources/a',
    );
    assert.equal(
      view.container.querySelector('.ov-viking-bot__compile-source-count')
        .textContent,
      '+1',
    );
    await submit(view);
    await submit(view);
    assert.match(
      view.container.querySelector('.ov-viking-bot__compile-skill button')
        .textContent,
      /viking:\/\/skills\/\.\.\.\/SKILL.md/,
    );
    await submit(view);
    await submit(view);
    assert.equal(view.requests.length, 1);
    await submit(view);
    await settle();
    assert.equal(view.requests.length, 2);
    const wire = JSON.parse(view.requests[1].text);
    assert.equal(wire.type, 'request_user_input_response');
    assert.equal(wire.schema_version, '1.0');
    assert.equal(wire.tool_call_id, 'call-1');
    assert.deepEqual(
      wire.answers.map((answer) => answer.value),
      [
        'My-Wiki',
        'wiki',
        ['viking://resources/a', 'viking://resources/b'],
        'viking://resources/My-Wiki_wiki',
        'viking://skills/wiki',
        'Keep citations',
        {
          frequency: 'weekly',
          time: '12:27',
          weekday: 'wednesday',
          timezone: 'UTC',
        },
      ],
    );
    const answer = view.props.messages.find((message) => message.answerSummary);
    const local = utcCompileScheduleToLocal({
      frequency: 'weekly',
      weekday: 3,
      hour: 12,
      minute: 27,
    });
    const idx = (local.weekday ?? 1) - 1;
    const t = formatCompileWallClockTime(local.hour, local.minute);
    const tz = formatUtcOffsetLabel();
    assert.equal(answer.parts[0].text, view.requests[1].text);
    assert.deepEqual(answer.answerSummary[1], {
      label: '产物',
      value: '知识库',
    });
    assert.deepEqual(answer.answerSummary.at(-1), {
      label: '定时',
      value: `每周${'一二三四五六日'[idx]} ${t} (${tz})`,
    });
    assert.equal(
      view.saved.filter((message) => message.role === 'user').at(-1).parts[0]
        .text,
      view.requests[1].text,
    );
    assert.equal(view.props.interaction, undefined);
    await changeHitlLanguage('en');
    const enDay = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][idx];
    assert.match(
      view.props.messages
        .find((message) => message.answerSummary)
        .answerSummary.at(-1).value,
      new RegExp(`${enDay}.*${t} \\(${tz.replace('+', '\\+')}\\)`),
    );
    assert.equal(view.requests.length, 2);
  } finally {
    await view.unmount();
  }
});

test('the first skill picker opening loads system children for a preselected llm-wiki', async () => {
  const system = 'viking://system';
  const compile = `${system}/compile`;
  const examples = `${compile}/example-skills`;
  const skill = `${examples}/llm-wiki`;
  const source = 'viking://resources';
  const directories = new Map([
    ['viking://', [source, system]],
    [system, [compile, `${system}/memory`]],
    [compile, [examples]],
    [examples, [skill]],
  ]);
  const fetch = recordingFetch(({ path, uri }) => {
    assert.equal(path, '/api/v1/fs/ls');
    return ok(
      (directories.get(uri) ?? []).map((uri) => ({ uri, isDir: true })),
    );
  });
  const view = await mountHitl(
    [
      card('compile_source', 'Source'),
      card('compile_skill', 'Skill', {
        candidates: [{ uri: skill, label: 'llm-wiki' }],
      }),
    ],
    { fetch },
  );
  const picker = () => document.querySelector('.ov-context-picker');
  const directory = (name) =>
    picker().querySelector(`[role=treeitem][aria-label="${name}"]`);
  const systemRequests = () => fetch.calls.filter(({ uri }) => uri === system);

  try {
    await view.start();
    // The source picker loads the root listing into the shared query cache.
    await click(view.container.querySelector('[aria-haspopup=dialog]'));
    await settle();
    await click(directory('resources').querySelector('input'));
    await click(
      picker().querySelector('.ov-context-picker__actions button:last-child'),
    );
    await submit(view);

    await click(view.container.querySelector(`input[value="${skill}"]`));
    assert.equal(systemRequests().length, 0);
    await click(view.container.querySelector('[aria-haspopup=dialog]'));
    await settle();

    assert.equal(systemRequests().length, 1);
    assert.equal(directory('system')?.getAttribute('aria-expanded'), 'true');
    assert.ok(directory('compile'));
    assert.ok(directory('memory'));
  } finally {
    await view.unmount();
  }
});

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
