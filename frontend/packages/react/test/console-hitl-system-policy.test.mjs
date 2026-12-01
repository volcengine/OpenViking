import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h, useState } from 'react';
import { mount, ok, recordingFetch, settle } from './helpers/module-dom.mjs';
import { card } from './helpers/console-hitl.mjs';
import {
  blocked,
  group,
  source,
  target,
} from './helpers/compile-system-policy.mjs';

const {
  SourceField,
  TargetField,
  entries,
  presentCard,
  withEarlierAnswer,
  sourceSuggestions,
  parseCompileUri,
  parseSourceUris,
  compileTargetError,
  isSystemUri,
  createOvClient,
} = await import(`${process.env.OV_UI_TEST_HOOKS}/console-overlays.js`);

test('system identity decodes only the namespace and preserves valid URI spelling', () => {
  for (const uri of blocked) {
    assert.equal(isSystemUri(` ${uri} `), true);
    assert.equal(parseCompileUri(uri), uri.replace(/\/$/, ''));
    assert.equal(parseSourceUris(`${source}\n${uri}`), undefined);
    assert.equal(compileTargetError(uri), 'targetReadOnly');
    assert.deepEqual(
      entries(`${source}\n${uri}`, 'source').map((e) => e.uri),
      [source],
    );
  }
  for (const uri of [
    'viking://systematic/data',
    'viking://system-backup/data',
    'viking://resources/system/data',
    'viking://resources/%73ystem/data',
    'viking://%2573ystem/data',
    'viking://resources/%E4%B8%AD%E6%96%87%252F',
  ]) {
    assert.equal(isSystemUri(uri), false);
    assert.deepEqual(parseSourceUris(uri), [uri]);
    assert.equal(compileTargetError(uri), undefined);
  }
  for (const uri of [
    'viking://%73ystem%2Fprivate',
    'viking://resources/%2Fsystem',
    'viking://%ZZ/private',
  ]) {
    assert.equal(parseCompileUri(uri), undefined);
    assert.equal(parseSourceUris(uri), undefined);
  }
});

test('initial and previous-step values discard system sources and targets', () => {
  for (const uri of blocked) {
    for (const restored of [false, true]) {
      for (const [cardType, value, expected] of [
        ['compile_source', `${source}\n${uri}`, source],
        ['compile_source', uri, ''],
        ['compile_target', uri, target],
      ]) {
        const original = {
          id: cardType,
          cardType,
          title: 'Directory',
          payload: {},
          request: { kind: 'text', question: 'Directory', initialValue: value },
        };
        const current = restored
          ? withEarlierAnswer(original, {
              id: cardType,
              answer: { kind: 'text', value },
            })
          : original;
        const presented = presentCard(
          current,
          'en-US',
          {},
          [uri, target],
          [],
          [],
          { kept: restored },
        );
        assert.equal(presented.request.initialValue, expected);
        if (cardType === 'compile_target') {
          assert.equal(
            presentCard(current, 'en-US', {}, [uri], [], [], { kept: restored })
              .request.initialValue,
            undefined,
          );
        }
      }
    }
  }
});

test('mounted source and target fields clear forbidden drafts after request initialization', async () => {
  for (const [Field, className, initial, clean] of [
    [SourceField, 'source', `${source}\n${blocked[3]}`, source],
    [TargetField, 'target', blocked[3], ''],
  ]) {
    let value;
    let restore;
    function Host() {
      [value, restore] = useState(initial);
      return h(Field, {
        field: { value, onChange: restore, disabled: false, controlProps: {} },
        scope: {},
        suggested: [],
      });
    }
    const view = await mount(h(Host));
    try {
      assert.equal(value, clean);
      assert.doesNotMatch(
        view.container.textContent,
        /%73ystem|viking:\/\/system/i,
      );
      assert.ok(
        view.container.querySelector(`.ov-viking-bot__compile-${className}`),
      );
      await act(async () => restore(blocked[4]));
      await settle();
      assert.equal(value, '');
      assert.doesNotMatch(
        view.container.textContent,
        /%73%79|viking:\/\/system/i,
      );
    } finally {
      await view.unmount();
    }
  }
});

test('system references and canonical filesystem suggestions cannot prefill a source', async () => {
  const references = [source, ...blocked].map((uri) => ({
    type: 'context',
    contextType: 'resource',
    uri,
  }));
  assert.deepEqual(
    sourceSuggestions(group([source, ...blocked]).cards[0], {
      parts: references,
    }),
    [source],
  );
  const fetch = recordingFetch(({ uri }) =>
    ok({
      uri: uri === source ? blocked[3] : uri,
      isDir: true,
    }),
  );
  const client = createOvClient({ fetch, baseURL: 'https://ov.test' });
  let value;
  function Host() {
    const [current, onChange] = useState('');
    value = current;
    return h(SourceField, {
      field: { value: current, onChange, disabled: false, controlProps: {} },
      scope: { client },
      suggested: [source, ...blocked],
    });
  }
  const view = await mount(h(Host));
  try {
    assert.equal(value, '');
    assert.deepEqual(
      fetch.calls
        .filter((call) => call.path.endsWith('/fs/stat'))
        .map((call) => call.uri),
      [source],
    );
  } finally {
    await view.unmount();
  }
});
