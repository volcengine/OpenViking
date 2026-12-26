import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement } from 'react';

import { mount } from './helpers/module-dom.mjs';
import { FileTree } from '@openviking/react/components/file-tree';

globalThis.MutationObserver = window.MutationObserver;

// 只让文件树里的名称参与排版判断：宽度给得比文字窄，名称就是被截断的。
// Only the tree labels take part in the measurement: the reported width is
// narrower than the text, so every name counts as clipped.
{
  const proto = window.HTMLElement.prototype;
  Object.defineProperty(proto, 'clientWidth', {
    configurable: true,
    get() {
      return this.classList?.contains('ov-file-tree__label') && this.isConnected
        ? 80
        : 0;
    },
  });
  Object.defineProperty(proto, 'scrollWidth', {
    configurable: true,
    get() {
      if (!this.classList?.contains('ov-file-tree__label')) return 0;
      return this.isConnected ? (this.textContent?.length ?? 0) * 8 : 0;
    },
  });
}

const names = [
  '乘客舱温度长期参考轨迹与空调系统能效的耦合.md',
  '多目标策略性能验证与验证层级.md',
  '增程车热管理相关研究证据范围.md',
];

const rows = names.map((name, index) => ({
  kind: 'entry',
  id: `file-${index}`,
  type: 'file',
  depth: 0,
  uri: `viking://resources/${name}`,
  name,
}));

const labels = (container) => [
  ...container.querySelectorAll('.ov-file-tree__label'),
];

/** 浮层跟随名称显示：浮层可见时 Arco 会给触发器加上 open 类。 */
const showsHint = (label) => label.classList.contains('arco-tooltip-open');

const dispatch = async (target, event) =>
  act(async () => {
    target.dispatchEvent(event);
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

const hover = (target) =>
  dispatch(
    target,
    new window.MouseEvent('mouseover', { bubbles: true, relatedTarget: null }),
  );

/** 指针落到列表之外：没有 mouseout，只有新目标上的 mouseover。 */
const movePointerOutside = () =>
  dispatch(
    document.body,
    new window.MouseEvent('mouseover', { bubbles: true, relatedTarget: null }),
  );

test('a hint still closes when the hovered text node was replaced', async () => {
  const tree = await mount(createElement(FileTree, { rows }));
  try {
    // 首次悬停把文字换成浮层里的节点，原始的悬停节点已经不在文档里。
    // The first hover swaps the text for the node inside the popover; the node
    // that was hovered is gone.
    await hover(labels(tree.container)[0]);
    assert.equal(showsHint(labels(tree.container)[0]), true);

    // 指针落到列表外：新节点收不到 mouseleave，提示也要自己收起。
    // The pointer lands outside the list: the new node gets no mouseleave, and
    // the hint must still close.
    await movePointerOutside();
    assert.equal(showsHint(labels(tree.container)[0]), false);

    // 收起之后再次悬停仍然能显示。
    // Hovering again after it closed shows the hint again.
    await hover(labels(tree.container)[1]);
    assert.equal(showsHint(labels(tree.container)[1]), true);
  } finally {
    await tree.unmount();
  }
});

test('scrolling the tree closes the hint that hung over it', async () => {
  const tree = await mount(createElement(FileTree, { rows }));
  try {
    await hover(labels(tree.container)[0]);
    assert.equal(showsHint(labels(tree.container)[0]), true);

    // 滚动不会让指针下的行收到 mouseleave，提示必须跟随滚动收起。
    // Scrolling gives the row under the pointer no mouseleave, so the hint has
    // to close on the scroll itself.
    await act(async () => {
      tree.container
        .querySelector('.ov-file-tree__body')
        .dispatchEvent(new window.Event('scroll'));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    assert.equal(showsHint(labels(tree.container)[0]), false);
  } finally {
    await tree.unmount();
  }
});
