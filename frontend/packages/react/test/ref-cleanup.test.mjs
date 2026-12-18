import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h, createRef } from 'react';
import { mount } from './helpers/module-dom.mjs';

const { Popover, Tooltip, Dropdown, DropdownItem } = await import(
  process.env.OV_UI_TEST_HOOKS + '/ref-controls.js'
);

for (const [name, render] of [
  [
    'Tooltip',
    (ref) => h(Tooltip, { content: 'hint' }, h('button', { ref }, 'target')),
  ],
  [
    'Popover',
    (ref) => h(Popover, { content: 'hint' }, h('button', { ref }, 'target')),
  ],
  [
    'Dropdown',
    (ref) => h(Dropdown, { trigger: h('button', { ref }, 'target') }, 'item'),
  ],
  [
    'Nested item',
    (ref) =>
      h(Popover, { content: 'hint' }, h(DropdownItem, { ref }, 'target')),
  ],
]) {
  test(
    name + ' preserves React 19 callback cleanup and object refs',
    async () => {
      const calls = [];
      const attach = (node) => {
        assert.ok(node);
        calls.push(node);
        return () => {
          calls.push('released');
        };
      };
      const obj = createRef();
      const host = await mount(render(attach));
      const target = host.container.querySelector('button');
      try {
        await host.render(render(attach));
        assert.deepEqual(calls, [target]);
        await host.render(render(obj));
        assert.deepEqual(calls, [target, 'released']);
        assert.equal(obj.current, target);
        await host.render(render(attach));
        assert.equal(obj.current, null);
      } finally {
        await host.unmount();
      }
      assert.deepEqual(calls, [target, 'released', target, 'released']);
    },
  );
}
