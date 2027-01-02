import { assert, mount, ok, test } from './console-search-commands-fixture.mjs';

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
