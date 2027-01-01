import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h, useEffect } from 'react';
import { VikingBot } from '@openviking/react/components/viking-bot';
import { mount } from './helpers/module-dom.mjs';

const interaction = {
  requestKey: 'last-step',
  request: { kind: 'text', defaultValue: 'Draft', multiline: false },
  onSubmit() {},
};

function observeAnimation() {
  const originalAnimate = HTMLElement.prototype.animate;
  const animations = [];
  HTMLElement.prototype.animate = function (frames, options) {
    const animation = {
      frames,
      options,
      cancelled: false,
      playState: 'running',
      cancel() {
        this.cancelled = true;
      },
    };
    animations.push(animation);
    return animation;
  };
  return {
    animations,
    restore() {
      HTMLElement.prototype.animate = originalAnimate;
    },
  };
}

test('submission shows the loaded composer directly without remounting or animating it', async () => {
  const measurements = observeAnimation();
  let mounts = 0;
  function Composer() {
    useEffect(() => {
      mounts += 1;
    }, []);
    return h('textarea', { defaultValue: 'Preserved draft' });
  }
  const render = (pending = true, listKey = 'session') =>
    h(VikingBot, {
      messages: [],
      slots: { messageList: null, composer: h(Composer) },

      key: listKey,
      interaction: pending ? interaction : undefined,
    });
  const view = await mount(render(false));
  try {
    const editor = view.container.querySelector('textarea');
    editor.value = 'Edited draft';
    await view.render(render());
    assert.equal(view.container.querySelector('textarea'), editor);
    assert.equal(editor.closest('[hidden]')?.hidden, true);
    await view.render(render());
    assert.equal(measurements.animations.length, 0);
    assert.ok(view.container.querySelector('form'));
    await view.render(render(false));
    assert.equal(view.container.querySelector('textarea'), editor);
    assert.equal(editor.value, 'Edited draft');
    assert.equal(editor.closest('[hidden]'), null);
    assert.equal(mounts, 1, 'the heavy editor must not remount on submission');
    assert.equal(measurements.animations.length, 0);
    assert.equal(view.container.querySelector('form'), null);
    await view.render(render(false, 'another-session'));
    assert.equal(
      view.container.querySelector('.ov-viking-bot__input-region').style.height,
      '',
    );
  } finally {
    await view.unmount();
    measurements.restore();
  }
});

test('session changes leave no animation or fixed clarification height', async () => {
  const measurements = observeAnimation();
  const render = (pending, listKey) =>
    h(VikingBot, {
      messages: [],
      slots: { messageList: null, composer: h('textarea') },

      key: listKey,
      interaction: pending ? interaction : undefined,
    });
  const view = await mount(render(true, 'one'));
  try {
    await view.render(render(false, 'two'));
    assert.equal(measurements.animations.length, 0);
    await view.render(render(true, 'two'));
    await view.render(render(false, 'two'));
    assert.equal(measurements.animations.length, 0);
    assert.equal(view.container.querySelector('form'), null);
    assert.equal(view.container.querySelector('[hidden]'), null);
    assert.equal(
      view.container.querySelector('.ov-viking-bot__input-region').style.height,
      '',
    );
  } finally {
    await view.unmount();
    measurements.restore();
  }
});
