import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mount } from './helpers/console-dom.mjs';
import { act, click, key, type } from './helpers/command-console-dom.mjs';

test('Console shows the Compile guide and extended parameters in the selected locale', async () => {
  for (const [language, example, help, modelHelp, runtimeHelp] of [
    [
      'en',
      'ov find "What is the value of OpenViking?"',
      /Create a compilation configuration/,
      /server-side Runtime configuration/,
      /built-in VikingBot Runtime uses the server-side agent_loop provider and model[\s\S]*when the Runtime uses the Ark access point/,
    ],
    [
      'zh',
      'ov find "OpenViking 有什么价值？"',
      /创建编译配置，供 compile 执行/,
      /服务端 Runtime 配置决定/,
      /内置 VikingBot Runtime 使用服务端 agent_loop 的 provider 和 model[\s\S]*Runtime 使用方舟接入点时/,
    ],
  ]) {
    const host = await mount(
      async () => assert.fail('Examples and help are local to the Console'),
      { locale: language === 'zh' ? 'zh-CN' : 'en-US' },
    );
    try {
      const find = [
        ...host.container.querySelectorAll('.ov-command-console__empty-action'),
      ].find(
        (button) =>
          button.querySelector('.ov-command-console__empty-name')
            ?.textContent === 'find',
      );
      await click(find);
      assert.equal(host.input.value, example);
      await type(host.input, '/compile create');
      const create = [
        ...host.container.querySelectorAll('[role="option"]'),
      ].find((option) => option.textContent.includes('compile create'));
      await act(() => create.focus());
      const hint = host.container.querySelector('.ov-command-console__hint');
      assert.match(
        hint.querySelector('.ov-command-console__hint-usage').textContent,
        /\[--instruction <text>\] \[--args <json-object>\]/,
      );
      assert.deepEqual(
        [
          ...hint.querySelectorAll('table')[1].querySelectorAll('tbody code'),
        ].map((cell) => cell.textContent),
        [
          'model_name',
          'auto_update',
          'update_schedule',
          'update_schedule.frequency',
          'update_schedule.weekday',
          'update_schedule.hour',
          'update_schedule.minute',
        ],
      );
      assert.equal(
        hint.querySelector('a').href,
        language === 'zh'
          ? 'https://docs.openviking.net/zh/features/context-compilation'
          : 'https://docs.openviking.ai/en/features/context-compilation',
      );
      assert.match(hint.textContent, modelHelp);
      assert.match(hint.textContent, runtimeHelp);
      assert.doesNotMatch(hint.textContent, /doubao-2-1-lite/);
      assert.match(
        hint.textContent,
        language === 'zh'
          ? /有有效计划则为 true/
          : /true if a valid schedule is present/,
      );
      assert.match(
        hint.textContent,
        language === 'zh'
          ? /false 关闭定时自动执行，但保留已保存的 update_schedule/
          : /Set to false to disable scheduled runs while keeping the saved update_schedule/,
      );
      assert.match(hint.textContent, /00:00.{1,4}03:59/);
      await host.execute('ov help');
      const rows = [
        ...host.records
          .at(-1)
          .querySelectorAll('.ov-command-console__help-item'),
      ];
      assert.deepEqual(
        rows
          .slice(0, 4)
          .map(
            (row) =>
              row.querySelector('.ov-command-console__help-name').textContent,
          ),
        ['ov add-resource', 'ov add-skill', 'ov compile create', 'ov compile'],
      );
      assert.match(rows[2].textContent, help);
      await click(rows[0]);
      assert.equal(host.input.value, 'ov add-resource ');
      await type(host.input, '/help');
      await key(host.input, 'Tab');
      assert.equal(host.input.value, 'ov help ');
      await type(host.input, '/compile');
      await key(host.input, 'Tab');
      assert.equal(host.input.value, 'ov compile ');
      assert.equal(host.records.length, 1);
    } finally {
      await host.dispose();
    }
  }
});
