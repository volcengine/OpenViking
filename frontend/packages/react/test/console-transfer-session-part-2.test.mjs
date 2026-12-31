import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mount, ok } from './helpers/console-dom.mjs';

test('Console uses the CLI session routes and argument mappings', async () => {
  const calls = [];
  const host = await mount(async (url, init) => {
    calls.push({
      method: init.method,
      pathname: new URL(url).pathname.replace('/gateway', ''),
      body: init.body && JSON.parse(init.body),
    });
    return ok({});
  });
  try {
    await host.execute(
      'ov session new --session-id thread-id --event-tags source=qa --no-auto-commit',
    );
    assert.deepEqual(calls.at(-1), {
      method: 'POST',
      pathname: '/api/v1/sessions',
      body: {
        session_id: 'thread-id',
        memory_extraction_config: { events: { tags: ['source=qa'] } },
        auto_commit_policy: null,
      },
    });
    await host.execute('ov session config set thread-id --no-event-tags');
    assert.deepEqual(calls.at(-1), {
      method: 'PATCH',
      pathname: '/api/v1/sessions/thread-id/config',
      body: { memory_extraction_config: { events: { tags: [] } } },
    });
    const count = calls.length;
    await host.execute('ov session config set thread-id');
    assert.match(host.records.at(-1).textContent, /--no-auto-commit/);
    assert.equal(host.records.at(-1).dataset.status, 'error');
    assert.equal(calls.length, count);
    await host.execute(
      `ov session add-messages thread-id '[{"role":"user","content":"test"}]'`,
    );
    assert.deepEqual(calls.at(-1), {
      method: 'POST',
      pathname: '/api/v1/sessions/thread-id/messages/batch',
      body: { messages: [{ role: 'user', content: 'test' }] },
    });
    await host.execute('ov session commit thread-id --no-event-tags');
    assert.deepEqual(calls.at(-1), {
      method: 'POST',
      pathname: '/api/v1/sessions/thread-id/commit',
      body: { extraction_metadata: { event: { tags: [] } } },
    });
  } finally {
    await host.dispose();
  }
});
