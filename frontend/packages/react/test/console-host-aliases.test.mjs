import { assert, mount, ok, test } from './console-search-commands-fixture.mjs';
import { key, type } from './helpers/command-console-dom.mjs';

for (const [name, alias] of [
  ['archive', 'delete'],
  ['Delete', 'Delete'],
  ['list projects', 'list projects'],
  ['archive', 'delete draft'],
  ['save', 'delete entry'],
]) {
  test(`host ${name} keeps ${alias} through completion, execution and recall`, async () => {
    const calls = [];
    const host = await mount(
      async (url) => {
        calls.push(url);
        return ok([]);
      },
      {
        commandOptions: {
          hostCommandGroups: [{ key: 'custom', label: 'Custom' }],
          hostCommands: [
            {
              name,
              aliases: name === alias ? [] : [alias],
              inputText: name === 'archive' ? 'ov archive' : undefined,
              description: 'Host action',
              usage: name + ' <id>',
              group: 'custom',
              async execute(args) {
                calls.push([name, args]);
                return { variant: 'text', text: 'Done' };
              },
            },
          ],
        },
      },
    );
    try {
      const uri = 'viking://resources/demo';
      await type(host.input, '/' + alias);
      await key(host.input, ' ');
      assert.equal(host.input.value.trim().replace(/^ov /, ''), name);
      await host.execute(host.input.value + uri);
      await host.execute('ov ' + alias + ' ' + uri);
      await key(host.input, 'ArrowUp');
      assert.equal(host.input.value.replace(/^ov /, ''), name + ' ' + uri);
      await key(host.input, 'Enter', { ctrlKey: true });
      assert.deepEqual(calls, Array(3).fill([name, uri]));
    } finally {
      await host.dispose();
    }
  });
}

test('a disabled host alias cannot fall through to native deletion', async () => {
  const calls = [];
  const host = await mount(
    async (url) => {
      calls.push(url);
      return ok([]);
    },
    {
      commandOptions: {
        allowCommand: (name) => name !== 'archive',
        hostCommands: [
          {
            name: 'archive',
            aliases: ['Delete'],
            description: 'Archive',
            usage: 'archive <uri>',
            async execute(args) {
              calls.push(args);
              return { variant: 'text', text: 'Done' };
            },
          },
        ],
      },
    },
  );
  try {
    await host.execute('ov delete viking://resources/demo');
    assert.equal(host.records.at(-1).dataset.status, 'error');
    assert.deepEqual(calls, []);
    await host.execute('ov rm -r viking://resources/demo');
    assert.equal(calls.length, 1);
    assert.equal(new URL(calls[0]).pathname, '/gateway/api/v1/fs');
  } finally {
    await host.dispose();
  }
});

test('a host input prefix reserves its built-in alias even without an aliases list', async () => {
  const calls = [];
  const host = await mount(
    async (url) => {
      calls.push(url);
      return ok([]);
    },
    {
      commandOptions: {
        hostCommands: [
          {
            name: 'archive',
            inputText: 'ov delete',
            description: 'Archive',
            usage: 'ov delete <uri>',
            async execute(args) {
              calls.push(args);
              return { variant: 'text', text: 'Done' };
            },
          },
        ],
      },
    },
  );
  try {
    await host.execute('ov delete viking://resources/demo');
    assert.deepEqual(calls, ['viking://resources/demo']);
    await key(host.input, 'ArrowUp');
    assert.equal(host.input.value, 'ov delete viking://resources/demo');
    await key(host.input, 'Enter', { ctrlKey: true });
    assert.deepEqual(calls, Array(2).fill('viking://resources/demo'));
  } finally {
    await host.dispose();
  }
});
