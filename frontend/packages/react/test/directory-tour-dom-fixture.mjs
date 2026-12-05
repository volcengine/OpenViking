import assert from 'node:assert/strict';

import test, { afterEach } from 'node:test';

import { act, createElement as h } from 'react';

import { DirectoryTour } from '@openviking/react/components/directory-tour';

import { mount, settle } from './helpers/module-dom.mjs';

globalThis.MutationObserver = window.MutationObserver;

HTMLElement.prototype.scrollIntoView = () => {};

const frames = new Map();

let frameId = 0;

window.requestAnimationFrame = (callback) => {
  frames.set(++frameId, callback);
  return frameId;
};

window.cancelAnimationFrame = (id) => frames.delete(id);

const rect = (left, top, width, height) => ({
  left,
  top,
  width,
  height,
  right: left + width,
  bottom: top + height,
});

const originalRect = HTMLElement.prototype.getBoundingClientRect;

HTMLElement.prototype.getBoundingClientRect = function () {
  return this.classList.contains('ov-directory-tour')
    ? rect(0, 0, 270, 220)
    : originalRect.call(this);
};

const steps = [
  { id: 'one', target: 'one', title: 'Guide', description: 'Details' },
];

const props = { locale: 'en-US', open: true, steps };

const surface = () => document.querySelector('.ov-directory-tour');

async function frame() {
  const pending = [...frames.values()];
  frames.clear();
  await act(async () => pending.forEach((callback) => callback(0)));
}

function target(left = 100, top = 100) {
  const anchor = document.createElement('div');
  anchor.getBoundingClientRect = () => rect(left, top, 120, 32);
  document.body.append(anchor);
  return anchor;
}

afterEach(() => {
  assert.equal(frames.size, 0, 'unmount must cancel layout tracking');
  delete window.visualViewport;
});

function modal(tag = 'div', className = '') {
  const node = document.createElement(tag);
  node.className = className;
  if (tag === 'dialog') node.setAttribute('open', '');
  else if (!className) {
    node.setAttribute('role', 'dialog');
    node.setAttribute('aria-modal', 'true');
  }
  node.getBoundingClientRect = () => rect(200, 100, 500, 400);
  const input = document.createElement('input');
  node.append(input);
  document.body.append(node);
  input.focus();
  return node;
}

export {
  DirectoryTour,
  act,
  assert,
  frame,
  h,
  modal,
  mount,
  props,
  rect,
  settle,
  surface,
  target,
  test,
};
