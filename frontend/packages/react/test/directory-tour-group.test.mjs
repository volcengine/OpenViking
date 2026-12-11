import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h, StrictMode } from 'react';
import {
  DirectoryTour,
  DirectoryTourIntro,
} from '@openviking/react/components/directory-tour';
import { getI18n, initI18n } from '@openviking/react/i18n';
import { mount, settle } from './helpers/module-dom.mjs';

globalThis.MutationObserver = window.MutationObserver;
HTMLElement.prototype.scrollIntoView = function () {};
const box = (top, height) => ({
  top,
  bottom: top + height,
  left: 20,
  right: 320,
  width: 300,
  height,
});
function anchors() {
  const group = [100, 132, 164, 196].map((top) => {
    const row = document.createElement('div');
    row.getBoundingClientRect = () => box(top, 32);
    document.body.append(row);
    return row;
  });
  return group;
}
const step = {
  id: 'team',
  target: 'team',
  title: 'Team experiences',
  description: 'Shared knowledge',
  cardWidth: 320,
};

test('custom single-step content highlights all rows, keeps selection and completes only on click', async () => {
  await initI18n('en');
  const rows = anchors();
  rows[0].getBoundingClientRect = () => ({
    ...box(100, 32),
    right: 153,
    width: 133,
  });
  rows[1].setAttribute('aria-selected', 'true');
  const completions = [];
  let located = 0;
  let edited = 0;
  const locateTarget = async () => {
    located++;
    return rows;
  };
  const renderContent = ({ complete }) =>
    h(DirectoryTourIntro, {
      locale: 'en-US',
      title: 'Team',
      description: 'Shared knowledge',
      onDone: complete,
      features: [h('button', { onClick: () => edited++ }, 'Edit')],
    });
  const props = {
    locale: 'en-US',
    open: true,
    steps: [step],
    locateTarget,
    renderContent,
    onComplete: (result) => completions.push(result),
  };
  const view = await mount(h(StrictMode, null, h(DirectoryTour, props)));
  try {
    assert.equal(completions.length, 0);
    const dialog = document.querySelector('[role="dialog"]');
    assert.equal(dialog.style.width, '320px');
    const highlight = dialog.querySelector('.ov-directory-tour__highlight');
    assert.equal(highlight.style.top, '100px');
    assert.equal(highlight.style.height, '128px');
    assert.equal(highlight.style.width, '300px');
    assert.equal(dialog.parentElement.style.left, '159px');
    assert.equal(dialog.querySelector('.ov-directory-tour__progress'), null);
    assert.equal(rows[1].getAttribute('aria-selected'), 'true');
    const count = located;
    await act(() => getI18n().changeLanguage('zh'));
    assert.equal(
      located,
      count,
      'language changes must not locate the target again',
    );
    await act(async () =>
      dialog.querySelector('.ov-directory-tour__features button').click(),
    );
    assert.equal(edited, 1);
    assert.equal(
      completions.length,
      0,
      'edit is independent of acknowledgement',
    );
    await act(async () => {
      rows.forEach((row, index) => {
        row.getBoundingClientRect = () => box(-40 + index * 32, 32);
      });
      window.dispatchEvent(new window.Event('scroll'));
    });
    assert.equal(
      dialog.parentElement.style.visibility,
      'visible',
      'visible children keep a group callout visible',
    );
    assert.equal(highlight.style.top, '0px');
    assert.equal(highlight.style.height, '88px');
    await act(async () => {
      rows.forEach((row, index) => {
        row.getBoundingClientRect = () => box(100 + index * 32, 32);
      });
      window.dispatchEvent(new window.Event('scroll'));
    });
    rows.at(-1).remove();
    await settle();
    assert.equal(
      highlight.style.height,
      '96px',
      'removed children shrink the group highlight',
    );
    await act(async () =>
      dialog.querySelector('.ov-directory-tour__primary').click(),
    );
    assert.equal(document.querySelector('[role="dialog"]'), null);
    assert.deepEqual(completions, [{ skippedStepIds: [] }]);

    await view.render(h(DirectoryTour, { ...props, open: false }));
    await view.render(h(DirectoryTour, props));
    await act(async () => rows[0].remove());
    await settle();
    const fallback = document.querySelector('[role="dialog"]');
    assert.ok(fallback.querySelector('[role="status"]'));
    assert.equal(completions.length, 1);
    await act(async () =>
      fallback.querySelector('.ov-directory-tour__primary').click(),
    );
    assert.equal(document.querySelector('[role="dialog"]'), null);
    assert.deepEqual(completions[1], { skippedStepIds: [step.id] });
  } finally {
    await view.unmount();
    rows.forEach((row) => row.remove());
  }
});

test('custom content does not mount for timed-out anchors or late resolutions', async () => {
  await initI18n('en');
  let resolve;
  let signal;
  let rendered = 0;
  const completions = [];
  const rows = anchors();
  const view = await mount(
    h(DirectoryTour, {
      locale: 'en-US',
      open: true,
      steps: [step],
      locateTimeout: 10,
      locateTarget: (_, lookupSignal) => {
        signal = lookupSignal;
        return new Promise((done) => {
          resolve = done;
        });
      },
      onComplete: (result) => completions.push(result),
      renderContent: () => {
        rendered++;
        return 'Ready';
      },
    }),
  );
  try {
    await act(async () => new Promise((done) => setTimeout(done, 20)));
    assert.equal(signal.aborted, true);
    const fallback = document.querySelector('[role="dialog"]');
    assert.match(
      fallback.querySelector('[role="status"]').textContent,
      /could not be found/,
    );
    assert.deepEqual(completions, []);
    await act(async () => resolve(rows));
    assert.equal(rendered, 0);
    assert.equal(
      fallback.querySelector('.ov-directory-tour__primary').textContent,
      'Got it',
    );
    await act(async () =>
      fallback.querySelector('.ov-directory-tour__primary').click(),
    );
    assert.deepEqual(completions, [{ skippedStepIds: [step.id] }]);
  } finally {
    await view.unmount();
    rows.forEach((row) => row.remove());
  }
});
