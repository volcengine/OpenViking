import { assert, mount, ok, test } from './console-search-commands-fixture.mjs';
import { key, type } from './helpers/command-console-dom.mjs';

for (const [name, alias, inputText] of [
  ['archive', 'delete', 'ov archive'],
  ['Delete', 'Delete'],
  ['list projects', 'list projects'],
  ['archive', 'delete draft', 'ov archive'],
  ['save', 'delete entry'],
  ['archive', 'delete -r', 'archive'],
  ['list projects', 'list projects', 'list projects'],
  ['archive', 'list projects', 'ov delete draft'],
]) {
  test(`host ${name} keeps ${alias} as ${inputText ?? name} through completion, execution and recall`, async () => {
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
              inputText,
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
      if (alias === 'delete -r') {
        await type(host.input, '/delete');
        const space = await key(host.input, ' ');
        assert.equal(space.defaultPrevented, false);
        await type(host.input, host.input.value + ' -r');
      } else await type(host.input, '/' + alias);
      await key(host.input, ' ');
      const expected = inputText ?? 'ov ' + name;
      assert.equal(host.input.value.trim(), expected);
      await host.execute(host.input.value + uri);
      await host.execute('ov ' + alias + ' ' + uri);
      await key(host.input, 'ArrowUp');
      assert.equal(host.input.value, 'ov ' + alias + ' ' + uri);
      await key(host.input, 'Enter', { ctrlKey: true });
      assert.deepEqual(calls, Array(3).fill([name, uri]));
    } finally {
      await host.dispose();
    }
  });
}

for (const fallback of ['native', 'host', 'primary']) {
  test(`a denied multiword command cannot fall through to a shorter ${fallback} alias on recall`, async () => {
    const calls = [];
    const hostCommand = (name, aliases, inputText) => ({
      name,
      aliases,
      inputText,
      description: name,
      usage: name + ' <uri>',
      async execute(args) {
        calls.push([name, args]);
        return { variant: 'text', text: 'Done' };
      },
    });
    const hostCommands = [hostCommand('archive', ['Delete -r'])];
    if (fallback !== 'native') {
      const name = fallback === 'primary' ? 'delete' : 'save';
      hostCommands.push(hostCommand(name, ['delete'], 'ov save'));
    }
    const host = await mount(
      async (url) => {
        calls.push(url);
        return ok([]);
      },
      {
        commandOptions: {
          allowCommand: (name) => name !== 'archive',
          hostCommands,
        },
      },
    );
    try {
      if (fallback === 'primary') {
        await type(host.input, '/save');
        await key(host.input, ' ');
        assert.equal(host.input.value, 'ov save ');
      }
      await type(host.input, '/delete');
      await key(host.input, 'Tab');
      const target = fallback === 'native' ? 'ov rm ' : 'ov save ';
      assert.equal(host.input.value, target);
      await type(host.input, '/delete');
      const space = await key(host.input, ' ');
      const prefix = host.input.value + (space.defaultPrevented ? '' : ' ');
      assert.match(prefix, /^(?:ov |\/)delete $/i);
      const original = prefix + '-r viking://resources/demo';
      await host.execute(original);
      const bubble = host.records
        .at(-1)
        .querySelector('.ov-command-console__bubble-text');
      assert.equal(bubble.textContent, original);
      await key(host.input, 'ArrowUp');
      assert.equal(host.input.value, original);
      await key(host.input, 'Enter', { ctrlKey: true });
      assert.equal(host.records.at(-1).dataset.status, 'error');
      assert.deepEqual(calls, []);
      await host.execute('ov rm -r viking://resources/demo');
      assert.equal(calls.length, 1);
      assert.equal(new URL(calls[0]).pathname, '/gateway/api/v1/fs');
    } finally {
      await host.dispose();
    }
  });
}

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

test('completion cannot assign the name of another host to a command', async () => {
  const calls = [];
  const host = await mount(
    async (url) => {
      calls.push(url);
      return ok([]);
    },
    {
      commandOptions: {
        hostCommandGroups: [{ key: 'custom', label: 'Custom' }],
        hostCommands: ['archive', 'delete'].map((name) => ({
          name,
          description: name,
          group: 'custom',
          usage: name + ' <id>',
          inputText: 'ov delete',
          async execute(args) {
            calls.push([name, args]);
            return { variant: 'text', text: 'Done' };
          },
        })),
      },
    },
  );
  try {
    await type(host.input, '/archive');
    await key(host.input, ' ');
    await host.execute(host.input.value + 'item');
    await key(host.input, 'ArrowUp');
    await key(host.input, 'Enter', { ctrlKey: true });
    await host.execute('ov delete item');
    assert.deepEqual(calls, [
      ['archive', 'item'],
      ['archive', 'item'],
      ['delete', 'item'],
    ]);
  } finally {
    await host.dispose();
  }
});
