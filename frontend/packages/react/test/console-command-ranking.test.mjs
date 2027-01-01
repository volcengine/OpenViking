import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mount } from './helpers/console-dom.mjs';
import { key, type } from './helpers/command-console-dom.mjs';

const names = (host) =>
  [
    ...host.container.querySelectorAll('.ov-command-console__suggestion-name'),
  ].map((name) => name.textContent);

test('filtered palette displays and accepts prefix matches first', async () => {
  const host = await mount(
    () => assert.fail('Opening the palette does not execute commands'),
    { locale: 'zh-CN' },
  );
  try {
    await type(host.input, '/s');
    const visible = names(host);
    assert.equal(visible[0], 'stat');
    assert.ok(visible.indexOf('search') < visible.indexOf('ls'));
    await key(host.input, 'Tab');
    assert.equal(host.input.value, 'ov stat ');
  } finally {
    await host.dispose();
  }
});

test('CLI palette prioritizes an exact command over longer prefixes', async () => {
  const host = await mount(
    () => assert.fail('Opening the palette does not execute commands'),
    { locale: 'zh-CN' },
  );
  try {
    await type(host.input, 'ov ');
    await key(host.input, 'Tab');
    await type(host.input, 'ov compile');
    assert.deepEqual(names(host).slice(0, 2), ['compile', 'compile create']);
    await key(host.input, 'Tab');
    assert.equal(host.input.value, 'ov compile ');
  } finally {
    await host.dispose();
  }
});

test('CLI palette removes commands repeated across groups', async () => {
  const host = await mount(
    () => assert.fail('Opening the palette does not execute commands'),
    { locale: 'zh-CN' },
  );
  try {
    await type(host.input, 'ov ');
    await key(host.input, 'Tab');
    const visible = names(host);
    assert.equal(new Set(visible).size, visible.length);
    assert.equal(visible.filter((name) => name === 'find').length, 1);
    assert.equal(visible.filter((name) => name === 'read').length, 1);
  } finally {
    await host.dispose();
  }
});
