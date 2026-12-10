import assert from 'node:assert/strict';
import test from 'node:test';
import { ok, recordingFetch } from './helpers/module-dom.mjs';
import {
  card,
  initHitlI18n,
  mountHitl,
  settle,
  submit,
} from './helpers/console-hitl.mjs';

test('confirmation rejects a canonical target inside the current user’s source alias', async () => {
  await initHitlI18n('en');
  const alias = 'viking://~/resources/source';
  const target = 'viking://resources/notes_wiki';
  const fetch = recordingFetch(({ uri }) =>
    ok({
      uri: uri === target ? 'viking://user/alice/resources/source/wiki' : uri,
      isDir: true,
    }),
  );
  const view = await mountHitl(
    [
      card('compile_source', 'Source', { suggested_values: [alias] }),
      card('compile_target', 'Target', { suggested_value: target }),
    ],
    { fetch, requestOptions: { userId: 'alice' } },
  );
  try {
    await view.start();
    assert.ok(view.container.querySelector('dl'));
    await submit(view);
    await settle();
    assert.match(
      document.body.textContent,
      /separate from every source directory/,
    );
    assert.equal(view.requests.length, 1);
  } finally {
    await view.unmount();
  }
});
