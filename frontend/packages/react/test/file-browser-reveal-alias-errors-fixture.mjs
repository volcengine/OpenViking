import assert from 'node:assert/strict';

import test from 'node:test';

import { setTimeout as delay } from 'node:timers/promises';

import { act, createElement as h, createRef } from 'react';

import { FileBrowser } from '@openviking/react/modules/file-browser';

import { OpenVikingProvider } from '@openviking/react/client';

import { mount, ok, recordingFetch, settle } from './helpers/module-dom.mjs';

import { command } from './helpers/file-browser-reveal.mjs';

const root = 'viking://~/resources';

const alias = `${root}/a.png`;

const canonical = 'viking://user/default/resources/a.png';

const isHomeLookup = (call) =>
  call.path === '/api/v1/fs/stat' && call.uri === 'viking://~';

const home = () => ok({ uri: 'viking://user/default', isDir: true });

const failure = (status, code) =>
  Response.json(
    { status: 'error', error: { code, message: 'Alias lookup failed' } },
    { status, headers: { 'x-request-id': 'lookup-1' } },
  );

async function browser(lookup, requestOptions) {
  const fetch = recordingFetch((call) => {
    if (isHomeLookup(call)) return lookup(call.init.signal);
    if (call.path === '/api/v1/fs/ls') return ok([{ uri: alias }]);
    if (call.path === '/api/v1/fs/stat')
      return ok({ uri: call.uri, isDir: false });
    return ok('');
  });
  const handle = createRef();
  const view = await mount(
    h(
      OpenVikingProvider,
      { fetch, ...requestOptions },
      h(FileBrowser, {
        ref: handle,
        rootUri: root,
        slots: { dashboard: null },
      }),
    ),
  );
  return {
    view,
    handle,
    lookups: () => fetch.calls.filter(isHomeLookup).length,
  };
}

const capture = (handle, uri = canonical) =>
  handle.current.openResource(uri).then(
    (result) => ({ result }),
    (error) => ({ error }),
  );

async function openCanonical(handle) {
  let result;
  await act(async () => {
    result = capture(handle);
  });
  await settle();
  return result;
}

export {
  act,
  alias,
  assert,
  browser,
  capture,
  command,
  delay,
  failure,
  home,
  ok,
  openCanonical,
  test,
};
