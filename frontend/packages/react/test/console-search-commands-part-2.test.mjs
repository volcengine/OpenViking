import { assert, mount, ok, test } from './console-search-commands-fixture.mjs';

test('grep and glob pass their flags and defaults to the native data plane', async () => {
  const calls = [];
  const host = await mount(async (url, init) => {
    calls.push({ path: new URL(url).pathname, body: JSON.parse(init.body) });
    return ok({ matches: [] });
  });
  try {
    await host.execute(
      'ov grep "read me" -u viking://resources -i -n 32 -x viking://resources/archive -L 2',
    );
    assert.deepEqual(calls.at(-1), {
      path: '/gateway/api/v1/search/grep',
      body: {
        pattern: 'read me',
        uri: 'viking://resources',
        case_insensitive: true,
        node_limit: 32,
        exclude_uri: 'viking://resources/archive',
        level_limit: 2,
      },
    });

    await host.execute(
      'ov grep readme -u viking://resources --case_insensitive --node_limit 16',
    );
    assert.deepEqual(calls.at(-1).body, {
      pattern: 'readme',
      uri: 'viking://resources',
      case_insensitive: true,
      node_limit: 16,
      level_limit: 10,
    });

    await host.execute('ov glob *.md');
    assert.deepEqual(calls.at(-1), {
      path: '/gateway/api/v1/search/glob',
      body: { pattern: '*.md', uri: 'viking://', node_limit: 256 },
    });

    await host.execute(
      'ov grep readme -u viking://resources --limit 12 --tags team=qa,kind=docs --fields tags --before-context 2 -a 3',
    );
    assert.deepEqual(calls.at(-1).body, {
      pattern: 'readme',
      uri: 'viking://resources',
      case_insensitive: false,
      node_limit: 12,
      level_limit: 10,
      tags: ['team=qa', 'kind=docs'],
      include_tags: true,
      before_context: 2,
      after_context: 3,
    });
    await host.execute('ov glob *.md --limit 8 --tags team=qa -f size,tags');
    assert.deepEqual(calls.at(-1).body, {
      pattern: '*.md',
      uri: 'viking://',
      node_limit: 8,
      tags: ['team=qa'],
      include_tags: true,
      extra_fields: ['size', 'tags'],
    });
    for (const word of ['true', 'false']) {
      await host.execute(`ov grep -i ${word} -u viking://resources`);
      assert.equal(calls.at(-1).body.pattern, word);
      assert.equal(calls.at(-1).body.case_insensitive, true);
    }
    await host.execute('ov grep -L2 -uviking://resources/a=b needle');
    assert.deepEqual(calls.at(-1).body, {
      pattern: 'needle',
      uri: 'viking://resources/a=b',
      case_insensitive: false,
      node_limit: 256,
      level_limit: 2,
    });
    for (const [flag, uri, display = uri] of [
      ['-u=viking://resources/a=b', 'viking://resources/a=b'],
      ['-iu=viking://resources/a=b', 'viking://resources/a=b'],
      ['-iu"=viking://resources/a=b"', 'viking://resources/a=b'],
      [
        '-iu"=viking://resources/"demo',
        'viking://resources/demo',
        'viking://resources/"demo',
      ],
      ['-u"" viking://resources', 'viking://resources'],
      ['-iu"viking://resources/a b"', 'viking://resources/a b'],
      ['-u"viking://resources/a b"', 'viking://resources/a b'],
    ]) {
      const before = calls.length;
      await host.execute('ov grep ' + flag + ' needle');
      assert.equal(calls.length, before + 1, flag);
      assert.equal(calls.at(-1).body.uri, uri);
      assert.equal(calls.at(-1).body.case_insensitive, flag.startsWith('-iu'));
      const link = host.records
        .at(-1)
        .querySelector('.ov-command-console__bubble-text a');
      assert.equal(link.textContent, display, flag);
      assert.equal(link.getAttribute('href'), uri, flag);
    }
    const count = calls.length;
    await host.execute(
      'ov grep readme -u viking://resources --after-context -1',
    );
    assert.equal(host.records.at(-1).dataset.status, 'error');
    assert.equal(calls.length, count);
  } finally {
    await host.dispose();
  }
});

test('the console advertises and runs an allowed host command with its arguments intact', async () => {
  let seen;
  const host = await mount(
    async () => {
      throw new Error('Unexpected native call');
    },
    {
      commandOptions: {
        hostCommandGroups: [{ key: 'custom', label: 'Custom commands' }],
        hostCommands: [
          {
            name: 'custom fields',
            description: 'Read example fields',
            usage: 'ov custom fields <name>',
            group: 'custom',
            async execute(args, signal) {
              seen = { args, signal };
              return { variant: 'text', text: 'Example fields' };
            },
          },
        ],
      },
    },
  );
  try {
    await host.execute('ov help');
    assert.match(host.records.at(-1).textContent, /Custom commands/);
    assert.match(host.records.at(-1).textContent, /custom fields/);
    await host.execute('/custom fields "quoted name"');
    assert.equal(seen.args, '"quoted name"');
    assert.ok(seen.signal instanceof AbortSignal);
    assert.match(host.records.at(-1).textContent, /Example fields/);
  } finally {
    await host.dispose();
  }
});

test('individually quoted URIs keep their own link boundaries', async () => {
  const host = await mount(async () => ok([]));
  try {
    const uris = ['viking://resources/a', 'viking://resources/b'];
    await host.execute(`ov find notes -u '${uris[0]}',"${uris[1]}"`);
    const links = host.records
      .at(-1)
      .querySelectorAll('.ov-command-console__bubble-text a');
    assert.deepEqual(
      Array.from(links, (link) => [
        link.textContent,
        link.getAttribute('href'),
      ]),
      uris.map((uri) => [uri, uri]),
    );
  } finally {
    await host.dispose();
  }
});
