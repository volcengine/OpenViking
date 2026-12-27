import assert from 'node:assert/strict';

import test from 'node:test';

import { act, createElement as h } from 'react';

import { OpenVikingProvider as BrowserProvider } from '@openviking/react/client';

import { FileBrowser } from '@openviking/react/modules/file-browser';

import { OpenVikingProvider } from './helpers/internal-hooks.mjs';

import { useFileBrowser } from './helpers/internal-hooks.mjs';

import {
  mount,
  settle,
  ok,
  recordingFetch,
  deferred,
} from './helpers/module-dom.mjs';

const root = 'viking://user/alice/resources';

const wiki = `${root}/wiki`;

let browser;

function Probe({ kinds, renderDashboard, currentUri = wiki }) {
  browser = useFileBrowser({
    rootUri: root,
    currentUri,
    onUriChange() {},
    dashboardKinds: kinds,
    renderDashboard,
  });
  return h(
    'div',
    null,
    browser.previewTabs?.find((tab) => tab.key === browser.previewKey)?.content,
  );
}

export {
  BrowserProvider,
  FileBrowser,
  OpenVikingProvider,
  Probe,
  act,
  assert,
  browser,
  deferred,
  h,
  mount,
  ok,
  recordingFetch,
  root,
  settle,
  test,
  wiki,
};
