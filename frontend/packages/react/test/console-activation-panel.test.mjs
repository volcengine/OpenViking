import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h, StrictMode } from 'react';
import { ConsoleActivationPanel } from '@openviking/react/modules/console';
import { deferred, mount } from './helpers/module-dom.mjs';

const panel = (props) => h(StrictMode, null, h(ConsoleActivationPanel, props));
const ready = { initialState: { status: 'ready' } };
const start = {
  initialState: { status: 'not-started' },
  async isEligible() {
    return true;
  },
  async getStatus() {
    return 'not-started';
  },
};

test('each failed activation reports once even when retries reuse an Error', async () => {
  const errors = [],
    fault = new Error('offline');
  let starts = 0,
    completions = 0,
    enabled = false;
  const activation = {
    ...start,
    async getStatus() {
      return enabled ? 'ready' : 'not-started';
    },
    async start() {
      if (++starts < 3) throw fault;
      enabled = true;
    },
  };
  const props = () => ({
    activation,
    onError: (...args) => errors.push(args),
    onReady: () => completions++,
  });
  const view = await mount(panel(props()));
  try {
    for (let n = 1; n <= 3; n++) {
      const action = view.container.querySelector('section button:enabled');
      assert.ok(action);
      await act(async () => action.click());
      await view.render(panel(props()));
      assert.equal(starts, n);
      assert.equal(errors.length, Math.min(2, n));
      assert.equal(completions, Number(n === 3));
    }
    assert.deepEqual(errors, [
      [fault, 'start-error'],
      [fault, 'start-error'],
    ]);
    assert.ok(!view.container.querySelector('section button'));
  } finally {
    await view.unmount();
  }
});

test('initial status errors can be undefined and survive scope changes without duplicate reporting', async () => {
  const reported = [];
  const activation = { initialState: { status: 'error', error: undefined } };
  const render = (scopeKey) =>
    panel({
      scopeKey,
      activation,
      onError: (e, phase) => reported.push([scopeKey, e, phase]),
    });
  const view = await mount(render('a'));
  try {
    await view.render(render('a'));
    await view.render(render('b'));
    assert.deepEqual(reported, [
      ['a', undefined, 'load-error'],
      ['b', undefined, 'load-error'],
    ]);
  } finally {
    await view.unmount();
  }
});

test('returning to a ready scope after another check reports readiness and ignores stale results', async () => {
  const notices = [],
    late = deferred();
  const pending = {
    ...start,
    initialState: undefined,
    getStatus: () => late.promise,
  };
  const render = (scopeKey, activation) =>
    panel({ scopeKey, activation, onReady: () => notices.push(scopeKey) });
  const view = await mount(render('a', ready));
  try {
    await view.render(render('b', pending));
    assert.ok(view.container.querySelector('[aria-busy=true]'));
    await view.render(render('a', ready));
    await act(async () => late.resolve('ready'));
    await view.render(render('a', ready));
    assert.deepEqual(notices, ['a', 'a']);
    assert.ok(!view.container.querySelector('[aria-busy=true]'));
  } finally {
    await view.unmount();
  }
});

test('an unscoped adapter replacement reports each rejected eligibility check before status or start', async () => {
  const reports = [],
    unexpected = [];
  const render = () =>
    panel({
      activation: {
        isEligible: () => Promise.reject(undefined),
        getStatus: async () => {
          unexpected.push('read');
          return 'not-started';
        },
        start: async () => {
          unexpected.push('start');
        },
      },
      onError: (...event) => reports.push(event),
    });
  const view = await mount(render());
  try {
    await view.render(render());
    assert.deepEqual(reports, [
      [undefined, 'collection-error'],
      [undefined, 'collection-error'],
    ]);
    assert.deepEqual(unexpected, []);
  } finally {
    await view.unmount();
  }
});

test('ConsoleActivationPanel renders activation media and custom action slot', async () => {
  const view = await mount(
    panel({
      activation: {
        ...start,
        media: h('div', { 'data-slot': 'media' }, 'Media Slot'),
      },
      slots: {
        actions: h('div', { 'data-slot': 'actions' }, 'Actions Slot'),
      },
    }),
  );
  try {
    assert.ok(view.container.querySelector('[data-slot="media"]'));
    assert.ok(view.container.querySelector('[data-slot="actions"]'));
  } finally {
    await view.unmount();
  }
});

test('inline equal initialState and media updates do not abort an in-flight bot start', async () => {
  const pendingStart = deferred();
  let startSignal;
  let started = false;
  let readyCalls = 0;
  const isEligible = async () => true;
  const getStatus = async () => (started ? 'ready' : 'not-started');
  const startBot = async (signal) => {
    startSignal = signal;
    await pendingStart.promise;
    started = true;
  };
  const renderPanel = (mediaLabel) =>
    panel({
      scopeKey: 'stable-scope',
      activation: {
        initialState: { status: 'not-started' },
        isEligible,
        getStatus,
        start: startBot,
        media: h('div', { 'data-slot': 'media' }, mediaLabel),
      },
      onReady: () => {
        readyCalls++;
      },
    });
  const view = await mount(renderPanel('Media V1'));
  try {
    const button = view.container.querySelector('section button:enabled');
    assert.ok(button);
    await act(async () => button.click());
    assert.ok(startSignal);
    assert.equal(startSignal.aborted, false);

    // Rerender with a fresh inline equal initialState and updated media while start is in flight.
    await view.render(renderPanel('Media V2'));
    assert.equal(startSignal.aborted, false);
    assert.equal(
      view.container.querySelector('[data-slot="media"]')?.textContent,
      'Media V2',
    );

    await act(async () => pendingStart.resolve());
    assert.equal(readyCalls, 1);
  } finally {
    await view.unmount();
  }
});
