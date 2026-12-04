import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { act } from 'react';
import {
  card,
  click,
  directoryFetch,
  input,
  initHitlI18n,
  mountHitl,
  settle,
  submit,
  tool,
} from './helpers/console-hitl.mjs';

beforeEach(() => initHitlI18n('zh'));

const sources = ['viking://resources/docs', 'viking://resources/notes'];
const outputQuestion = card('compile_output_type', 'Output', {
  options: [
    { value: 'wiki', label: 'Wiki' },
    { value: 'markdown', label: '日报' },
  ],
});

for (const [output, label, skillName] of [
  ['wiki', 'Wiki', 'llm-wiki'],
  ['markdown', '日报', 'daily-report'],
]) {
  test(`${label} keeps its confirmed type, name and sources across three tool replies`, async () => {
    const skill = `viking://system/skills/${skillName}/SKILL.md`;
    const target = `viking://resources/team_${output === 'wiki' ? 'wiki' : 'daily_report'}`;
    const fetch = directoryFetch(sources, (uri) => ({
      uri,
      isDir: !uri.endsWith('/SKILL.md'),
      access: 'manage',
    }));
    const view = await mountHitl(
      [card('compile_name', 'Name'), outputQuestion],
      {
        prompt: '基于目录生成日报',
        fetch,
        answerEvents: async function* (request) {
          const answers = JSON.parse(request.text).answers;
          if (answers.some((answer) => answer.card_type === 'compile_name'))
            yield tool(
              [
                card('compile_source', 'Source', { suggested_values: [] }),
                card('compile_skill', 'Skill', {
                  candidates: [{ uri: skill, label }],
                }),
              ],
              'select-sources',
            );
          else if (
            answers.some((answer) => answer.card_type === 'compile_source')
          )
            yield tool(
              [
                card('compile_schedule', 'Schedule'),
                card('compile_target', 'Target'),
                card('compile_instruction', 'Instructions'),
              ],
              'save-target',
            );
        },
      },
    );
    try {
      await view.start();
      assert.equal(view.props.interaction.request.question, '确认任务名称');
      await input(view.container.querySelector('[name=answer]'), 'team');
      await submit(view);
      await click(view.container.querySelector(`input[value="${output}"]`));
      await submit(view);
      await settle();
      assert.equal(view.requests.length, 2);
      assert.equal(
        view.props.interaction.request.question,
        output === 'wiki' ? '选择生成 Wiki 的源目录' : '选择生成日报的源目录',
      );
      await click(view.container.querySelector('[aria-haspopup=dialog]'));
      await settle();
      const picker = document.querySelector('.ov-context-picker');
      for (const name of ['docs', 'notes'])
        await click(
          picker.querySelector(`[role=treeitem][aria-label="${name}"] input`),
        );
      await click(
        picker.querySelector('.ov-context-picker__actions button:last-child'),
      );
      assert.equal(
        view.container.querySelector('.ov-viking-bot__compile-source-tag')
          .textContent,
        'viking://resources/docs',
      );
      const count = view.container.querySelector(
        '.ov-viking-bot__compile-source-count',
      );
      const selector = view.container.querySelector(
        '.ov-viking-bot__compile-selector',
      );
      assert.equal(count.textContent, '+1');
      await act(async () => count.focus());
      await settle();
      assert.equal(
        Boolean(document.querySelector('.ov-viking-bot__selection-popover')),
        false,
      );
      await act(async () => {
        selector.dispatchEvent(
          new window.MouseEvent('mouseover', { bubbles: true }),
        );
        await new Promise((resolve) => setTimeout(resolve, 320));
      });
      assert.equal(
        Boolean(document.querySelector('.ov-viking-bot__selection-popover')),
        false,
      );
      await act(async () => {
        count.dispatchEvent(
          new window.MouseEvent('mouseover', {
            bubbles: true,
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 320));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
      });
      assert.deepEqual(
        [
          ...document.querySelectorAll('.ov-viking-bot__selection-popover li'),
        ].map((node) => node.textContent),
        sources,
      );
      await act(async () =>
        count.dispatchEvent(
          new window.MouseEvent('mouseout', {
            bubbles: true,
            relatedTarget: selector,
          }),
        ),
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 400));
      });
      assert.equal(count.classList.contains('arco-popover-open'), false);
      await submit(view);
      await settle();
      assert.equal(
        view.props.interaction.request.question,
        `选择编译${output === 'wiki' ? ' Wiki ' : '日报'}的 Skill`,
      );
      assert.equal(
        view.container.querySelector('.ov-viking-bot__compile-selector-path')
          .textContent,
        'viking://system/.../SKILL.md',
      );
      await submit(view);
      await settle();
      assert.equal(view.requests.length, 3);
      assert.equal(
        JSON.parse(view.requests[2].text).answers.find(
          ({ card_type }) => card_type === 'compile_skill',
        ).value,
        skill,
      );
      assert.equal(
        view.props.interaction.request.question,
        `${label}${output === 'wiki' ? ' ' : ''}保存目录位置？`,
      );
      assert.equal(view.props.interaction.request.initialValue, target);
      await submit(view);
      assert.equal(view.props.interaction.request.question, '填写补充要求');
      await input(view.container.querySelector('[name=answer]'), '保留引用');
      await submit(view);
      assert.equal(
        view.props.interaction.request.question,
        '更新的频次和时间？',
      );
      assert.equal(view.requests.length, 3);
      await submit(view);
      await settle();
      const sent = JSON.parse(view.requests[3].text).answers;
      assert.deepEqual(
        sent.map(({ card_type }) => card_type),
        ['compile_schedule', 'compile_target', 'compile_instruction'],
      );
      assert.equal(sent[1].value, target);
      assert.equal(sent[2].value, '保留引用');
      assert.equal(view.props.interaction, undefined);
    } finally {
      await view.unmount();
    }
  });
}
