import { assert, mount, ok, test } from './console-search-commands-fixture.mjs';

test('rejects extra positionals and values on switches before sending requests', async () => {
  const calls = [];
  const host = await mount(async (url, init) => {
    calls.push([
      new URL(url).pathname,
      init.body ? JSON.parse(init.body) : null,
    ]);
    return ok({});
  });
  try {
    for (const input of [
      'write viking://resources/demo --wait false',
      'write viking://resources/demo --append true',
      'write viking://resources/demo draft',
      'rm --recursive=false viking://resources/demo',
      'rm -r=false viking://resources/demo',
      'session get --auto-create false',
      'session get demo --auto-create',
      'find --telemetry false hello',
      'find false hello',
      'grep -i false needle -u viking://resources',
      'grep -i true',
      'grep -i"=false" -u viking://resources',
      'grep -i""=false -u viking://resources',
      'grep -u viking:// needle',
      'grep -u viking:/// needle',
    ]) {
      await host.execute('ov ' + input);
      assert.equal(calls.length, 0, input);
      assert.equal(host.records.at(-1).dataset.status, 'error', input);
      if (input.startsWith('grep -i"'))
        assert.match(host.records.at(-1).textContent, /-i=false/);
    }
    await host.execute('ov grep -u viking:///resources needle');
    assert.equal(calls.pop()[1].uri, 'viking:///resources');
    await host.execute('ov write viking://resources/demo --content false');
    assert.equal(calls[0][1].content, 'false');
    await host.execute('ov session config set --no-auto-commit false');
    assert.deepEqual(calls[1], [
      '/gateway/api/v1/sessions/false/config',
      { auto_commit_policy: null },
    ]);
    await host.execute('ov session commit --no-event-tags false');
    assert.deepEqual(calls[2], [
      '/gateway/api/v1/sessions/false/commit',
      { extraction_metadata: { event: { tags: [] } } },
    ]);
  } finally {
    await host.dispose();
  }
});

test('a host delete command takes precedence over the rm alias', async () => {
  const native = [],
    seen = [];
  const host = await mount(
    async (url) => {
      native.push(url);
      return ok([]);
    },
    {
      commandOptions: {
        hostCommands: [
          {
            name: 'delete',
            description: 'Host delete',
            usage: 'delete <id>',
            group: 'custom',
            async execute(args) {
              seen.push(args);
              return { variant: 'text', text: 'handled' };
            },
          },
        ],
      },
    },
  );
  try {
    await host.execute('ov delete viking://resources/demo');
    assert.deepEqual(native, []);
    assert.deepEqual(seen, ['viking://resources/demo']);
  } finally {
    await host.dispose();
  }
});

test('rm -r and both aliases send the same recursive delete by default', async () => {
  const calls = [];
  const host = await mount(async (url, init) => {
    const parsed = new URL(url);
    calls.push([
      init.method,
      parsed.pathname,
      Object.fromEntries(parsed.searchParams),
    ]);
    return ok([]);
  });
  try {
    const uri = 'viking://resources/demo';
    for (const name of ['rm', 'del', 'delete']) {
      await host.execute('ov ' + name + ' -r ' + uri);
      assert.equal(host.records.at(-1).dataset.status, 'success', name);
    }
    assert.deepEqual(
      calls,
      Array(3).fill([
        'DELETE',
        '/gateway/api/v1/fs',
        { uri, recursive: 'true', wait: 'false' },
      ]),
    );
  } finally {
    await host.dispose();
  }
});

test('aliases respect an explicit host restriction on the native command', async () => {
  const calls = [];
  const host = await mount(
    async (url) => {
      calls.push(url);
      return ok([]);
    },
    {
      commandOptions: {
        allowCommand: (name) => name !== 'rm' && name !== 'mv',
      },
    },
  );
  try {
    for (const command of ['rm', 'del', 'delete', 'mv', 'rename']) {
      const args = ['mv', 'rename'].includes(command)
        ? 'viking://resources/a viking://resources/b'
        : '-r viking://resources/a';
      await host.execute('ov ' + command + ' ' + args);
      assert.equal(calls.length, 0, command);
      assert.equal(host.records.at(-1).dataset.status, 'error', command);
    }
  } finally {
    await host.dispose();
  }
});

test('node limits reject overflow and require positive retrieval limits', async () => {
  const calls = [];
  const host = await mount(async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const field = /\/search\/(find|search)$/.test(pathname)
      ? 'limit'
      : 'node_limit';
    calls.push(
      body ? body[field] : Number(searchParams.get('node_limit') ?? NaN),
    );
    return ok([]);
  });
  try {
    for (const command of [
      'ls -ra',
      'tree viking://resources',
      'grep word -u viking://resources',
      'glob *.md',
      'find notes',
      'search notes',
    ]) {
      const before = calls.length;
      const retrieval = /^(find|search) /.test(command);
      for (const flag of [
        '-n0',
        '--node-limit=2147483647',
        '-n-1',
        '-n2147483648',
      ]) {
        await host.execute('ov ' + command + ' ' + flag);
        assert.equal(
          host.records.at(-1).dataset.status,
          ['-n-1', '-n2147483648'].includes(flag) ||
            (retrieval && flag === '-n0')
            ? 'error'
            : 'success',
          command + flag,
        );
      }
      assert.deepEqual(
        calls.slice(before),
        retrieval ? [2147483647] : [0, 2147483647],
        command,
      );
    }
    const before = calls.length;
    for (const flag of [
      '-ran=0',
      '-rn"=10"',
      String.raw`-rn\=11`,
      '-rn"" 12',
      '-rn+13',
      '-r"" -n14',
      '-rn= 15',
    ]) {
      await host.execute('ov ls ' + flag);
    }
    assert.equal(host.records.at(-1).dataset.status, 'error');
    assert.deepEqual(calls.slice(before), [0, 10, 11, 12, 13, 14]);
  } finally {
    await host.dispose();
  }
});
