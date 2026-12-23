import assert from 'node:assert/strict';

import test from 'node:test';

import { act, createElement as h, createRef } from 'react';

import { QueryClient } from '@tanstack/react-query';

import { OpenVikingProvider } from '@openviking/react/client';

import { FileBrowser } from '@openviking/react/modules/file-browser';

import {
  deferred,
  mount,
  ok,
  recordingFetch,
  settle,
} from './helpers/module-dom.mjs';

const ROOT = 'viking://resources';

const ALPHA = `${ROOT}/alpha`;

const BETA = `${ROOT}/beta`;

const NESTED = `${BETA}/nested`;

const ARCHIVE = `${ROOT}/archive`;

const LATER = `${ROOT}/later`;

const CURRENT_FILE = `${ALPHA}/current.md`;

const LATER_FILE = `${LATER}/target.md`;

const NESTED_FILE = `${NESTED}/report.md`;

const ARCHIVED_FILE = `${ARCHIVE}/archive.md`;

const folders = new Set([ROOT, ALPHA, BETA, NESTED, ARCHIVE, LATER]);

const directory = (uri) => ({ uri, isDir: true });

const listPath = '/api/v1/fs/ls';

function listing({ path, uri, query }) {
  if (path === '/api/v1/fs/stat') return ok({ isDir: folders.has(uri) });
  if (path !== listPath) return ok('# Body');
  const offset = Number(query.offset);
  if (uri === ROOT)
    return offset
      ? ok([directory(ARCHIVE)])
      : ok([directory(ALPHA), directory(BETA), directory(LATER)], true);
  if (uri === BETA)
    return offset
      ? ok([directory(NESTED)])
      : ok([{ uri: `${BETA}/first.md` }], true);
  if (uri === NESTED) return ok([{ uri: NESTED_FILE }]);
  if (uri === ARCHIVE) return ok([{ uri: ARCHIVED_FILE }]);
  if (uri === ALPHA)
    return offset
      ? ok([{ uri: CURRENT_FILE }])
      : ok([{ uri: `${ALPHA}/first.md` }], true);
  if (uri === LATER) return ok([{ uri: LATER_FILE }]);
  return ok([]);
}

function browser(fetch, props, queryClient) {
  return h(
    OpenVikingProvider,
    { fetch, baseUrl: 'https://ov.test', queryClient },
    h(FileBrowser, { rootUri: ROOT, slots: { dashboard: null }, ...props }),
  );
}

const row = (view, uri) =>
  view.container.querySelector(`[data-file-tree-row-id="${uri}"]`);

const expanded = (view, uri) => row(view, uri)?.getAttribute('aria-expanded');

async function toggle(view, uri) {
  await act(() => row(view, uri).querySelector('[data-role="toggle"]').click());
  await settle();
}

export {
  ALPHA,
  ARCHIVE,
  ARCHIVED_FILE,
  BETA,
  CURRENT_FILE,
  LATER,
  LATER_FILE,
  NESTED,
  NESTED_FILE,
  QueryClient,
  ROOT,
  act,
  assert,
  browser,
  createRef,
  deferred,
  expanded,
  listPath,
  listing,
  mount,
  ok,
  recordingFetch,
  row,
  settle,
  test,
  toggle,
};
