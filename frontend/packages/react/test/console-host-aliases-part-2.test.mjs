import { assert, mount, ok, test } from './console-search-commands-fixture.mjs';
import { key, type } from './helpers/command-console-dom.mjs';

for (const inputText of [undefined, 'ov save']) {
  test(`space keeps an alias when its canonical input prefix (${inputText ?? 'save'}) starts a longer host command`, async () => {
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
              name: 'save',
              aliases: ['archive'],
              inputText,
              description: 'Save entry',
              group: 'custom',
              usage: 'save <id>',
              async execute(args) {
                calls.push(['save', args]);
                return { variant: 'text', text: 'Saved' };
              },
            },
            {
              name: 'save nightly',
              description: 'Save nightly snapshot',
              group: 'custom',
              usage: 'save nightly',
              async execute(args) {
                calls.push(['save nightly', args]);
                return { variant: 'text', text: 'Nightly' };
              },
            },
          ],
        },
      },
    );
    try {
      await type(host.input, '/archive');
      const space = await key(host.input, ' ');
      assert.equal(space.defaultPrevented, false);
      assert.equal(host.input.value, '/archive');
      await host.execute(host.input.value + ' nightly');
      assert.deepEqual(calls, [['save', 'nightly']]);
      await type(host.input, '/archive');
      await key(host.input, 'Tab');
      assert.equal(host.input.value, `${inputText ?? 'save'} `);
    } finally {
      await host.dispose();
    }
  });
}
