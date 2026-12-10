import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mount, ok } from './helpers/console-dom.mjs';

test('privacy commands are discoverable and use scoped native APIs on execution', async () => {
  const calls = [];
  const host = await mount(async (url, init) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path, body });
    return ok(body ? { matched_files: 1 } : { fields: [{ field: 'fixture' }] });
  });
  try {
    await host.execute('ov help');
    for (const command of ['privacy fields', 'privacy scan']) {
      assert.match(host.records.at(-1).textContent, new RegExp(command));
    }
    assert.deepEqual(calls, []);

    await host.execute('ov privacy fields credential github@team');
    assert.match(host.records.at(-1).textContent, /fixture/);
    await host.execute('ov privacy scan --uri viking://~/resources/example');
    assert.match(host.records.at(-1).textContent, /matched_files/);
    await host.execute(
      'ov privacy scan --uri viking://~/resources/example --fix --node-limit 15',
    );
    assert.deepEqual(calls, [
      {
        method: 'GET',
        path: '/gateway/api/v1/privacy-configs/credential/github%40team/fields',
        body: undefined,
      },
      {
        method: 'POST',
        path: '/gateway/api/v1/privacy-configs/scan',
        body: { uri: 'viking://~/resources/example', fix: false },
      },
      {
        method: 'POST',
        path: '/gateway/api/v1/privacy-configs/scan',
        body: {
          uri: 'viking://~/resources/example',
          fix: true,
          node_limit: 15,
        },
      },
    ]);

    for (const command of [
      'ov privacy fields credential ..',
      'ov privacy scan --fix',
      'ov privacy scan --uri viking://~/resources/example --node-limit 1001',
    ]) {
      await host.execute(command);
      assert.equal(host.records.at(-1).dataset.status, 'error');
    }
    assert.equal(calls.length, 3);
  } finally {
    await host.dispose();
  }
});

test('privacy commands distinguish unsupported routes, permission, and native failures', async () => {
  const missingTarget = {
    code: 'NOT_FOUND',
    message: 'Privacy config does not exist',
  };
  const failures = [
    [404, { detail: 'Not Found' }, /does not offer the privacy command/],
    [
      403,
      { error: { code: 'PERMISSION_DENIED', message: 'denied' } },
      /not have permission.*denied/,
    ],
    [
      400,
      {
        error: {
          code: 'InvalidParameter',
          message: 'ProxyMethod and ProxyPath are not allowed',
        },
      },
      /does not offer the privacy command.*ProxyMethod and ProxyPath/,
    ],
    [
      400,
      { error: { code: 'INVALID_ARGUMENT', message: 'Invalid input' } },
      /Invalid input/,
    ],
    [404, { error: missingTarget }, /Privacy config does not exist/],
    [
      503,
      { error: { code: 'UNAVAILABLE', message: 'Upstream timeout' } },
      /Upstream timeout/,
    ],
  ];
  let cursor = 0;
  const host = await mount(() => {
    const [status, body] = failures[cursor++];
    return Response.json(body, { status });
  });
  try {
    for (const [, , text] of failures) {
      await host.execute('ov privacy fields credential github');
      const record = host.records.at(-1);
      assert.equal(record.dataset.status, 'error');
      assert.match(record.textContent, text);
    }
  } finally {
    await host.dispose();
  }
});
