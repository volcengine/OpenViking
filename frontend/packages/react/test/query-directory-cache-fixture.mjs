import assert from 'node:assert/strict';

import test from 'node:test';

import { act, createElement as h } from 'react';

import { focusManager, QueryCache, QueryClient } from '@tanstack/react-query';

import {
  mount,
  deferred,
  ok,
  recordingFetch,
  settle,
} from './helpers/module-dom.mjs';

const hooks = process.env.OV_UI_TEST_HOOKS;

const { OpenVikingProvider, useOvClient } = await import(
  `${hooks}/provider.js`
);

const { useFsTree } = await import(`${hooks}/fs-tree.js`);

const { useSearchScopePage } = await import(`${hooks}/scope-page.js`);

const ROOT = 'viking://resources';

function setup(fetch, options = {}, onError) {
  const queryClient = new QueryClient({
    queryCache: new QueryCache({ onError }),
    defaultOptions: { queries: { retry: false, staleTime: 5000 } },
  });
  let tree, picker, client;
  function Probe() {
    client = useOvClient();
    tree = useFsTree({ client, rootUri: ROOT });
    picker = useSearchScopePage(ROOT);
    return null;
  }
  return {
    queryClient,
    element: () =>
      h(OpenVikingProvider, { fetch, queryClient, ...options }, h(Probe)),
    get tree() {
      return tree;
    },
    get picker() {
      return picker;
    },
    get client() {
      return client;
    },
  };
}

export {
  ROOT,
  act,
  assert,
  deferred,
  focusManager,
  mount,
  ok,
  recordingFetch,
  settle,
  setup,
  test,
};
