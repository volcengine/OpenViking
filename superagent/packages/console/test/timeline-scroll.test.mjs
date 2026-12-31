import assert from 'node:assert/strict';
import test from 'node:test';
import { timelineScroll } from '../console/timeline-scroll.js';

test('history prepends keep the same visible row and live appends follow only at the bottom', () => {
  const viewport = {
    classList: { add() {} }, addEventListener() {},
    clientHeight: 100,
    get scrollHeight() { return this.children.length * 50; },
    get scrollTop() { return this.position; },
    set scrollTop(value) { this.position = Math.min(Math.max(0, value), this.scrollHeight - this.clientHeight); },
    getBoundingClientRect() { return { top: 0 }; },
    position: 0,
  };
  const row = (id) => ({
    dataset: { timelineKey: id },
    getBoundingClientRect() {
      const top = viewport.children.indexOf(this) * 50 - viewport.scrollTop;
      return { top, bottom: top + 50 };
    },
  });
  viewport.children = ['3', '4', '5', '6'].map(row);
  const scroll = timelineScroll(viewport);
  scroll.latest();
  assert.equal(viewport.scrollTop, 100);
  const pinned = scroll.capture();
  viewport.children.push(row('7'));
  scroll.restore(pinned);
  assert.equal(viewport.scrollTop, 150);
  viewport.scrollTop = 25;
  const reading = scroll.capture();
  viewport.children.unshift(row('1'), row('2'));
  scroll.restore(reading, { prepend: true });
  assert.equal(viewport.scrollTop, 125);
  const next = scroll.capture();
  viewport.children.push(row('8'));
  scroll.restore(next);
  assert.equal(viewport.scrollTop, 125);
});

test('redraw restores the right nested evidence and a wheel inside it does not fetch history', () => {
  let wheel, loads = 0;
  const viewport = {
    classList: { add() {} }, children: [], scrollTop: 0, scrollHeight: 500, clientHeight: 100,
    addEventListener(type, handler) { if (type === 'wheel') wheel = handler; },
    getBoundingClientRect: () => ({ top: 0 }),
    querySelectorAll: () => blocks,
  };
  const block = (key, top = 0) => ({
    parentElement: viewport, dataset: { scrollKey: key }, scrollTop: top, scrollLeft: 0,
  });
  let blocks = [block('in1:memory-1', 127), block('in1:memory-2')];
  const scroll = timelineScroll(viewport, { preserveDetails: true, loadOlder: () => loads++ });
  const before = scroll.capture();
  blocks = [block('in2:memory-1'), block('in1:memory-2'), block('in1:memory-1')];
  scroll.restore(before, { prepend: true });
  assert.deepEqual(blocks.map(b => b.scrollTop), [0, 0, 127]);
  const target = { parentElement: blocks[2], scrollTop: 0 };
  wheel({ target, deltaY: -1 });
  assert.equal(loads, 0);
  blocks[2].scrollTop = 0;
  wheel({ target, deltaY: -1 });
  assert.equal(loads, 1);
});
