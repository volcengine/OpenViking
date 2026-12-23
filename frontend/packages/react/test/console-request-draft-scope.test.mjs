import assert from 'node:assert/strict';
import test from 'node:test';
import { mount, ok } from './helpers/console-dom.mjs';
import { act, type } from './helpers/command-console-dom.mjs';

const activation = {
  async isEligible() {
    return true;
  },
  async getStatus() {
    return 'ready';
  },
  async start() {
    assert.fail('A ready Bot must not be started again');
  },
};
const settle = () =>
  act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

const providerConfig = () => ({
  baseUrl: 'https://alice.invalid',
  apiKey: 'alice-fixture',
  accountId: 'alice-account',
  userId: 'alice',
  resourceId: 'alice-library',
  signal: new AbortController().signal,
});
const service = {
  async listSessions() {
    return [];
  },
  async createSession() {
    return { id: 'fixture', title: 'Fixture' };
  },
  async loadMessages() {
    return [];
  },
  async removeSession() {},
  async *stream() {
    yield { type: 'complete' };
  },
};
const propsFor = (chatOptions, changed) => ({
  chatOptions: { activation, ...chatOptions },
  conversation: {
    messages: [],
    slots: { composer: false },
    quickInputs: [
      { id: 'a', label: 'First draft', prompt: 'Private draft from Alice' },
      { id: 'b', label: 'Second draft', prompt: 'New draft from Bob' },
    ],
    onDraftChange: (value) => changed.push(value),
  },
});

for (const field of [
  'baseUrl',
  'apiKey',
  'accountId',
  'userId',
  'resourceId',
  'signal',
  'service',
  'userId and signal',
]) {
  test(`effective chat ${field} replacement isolates its draft`, async () => {
    const changed = [];
    const firstProvider = providerConfig();
    const nextProvider =
      field === 'service'
        ? firstProvider
        : field === 'userId and signal'
          ? {
              ...firstProvider,
              userId: 'bob',
              signal: new AbortController().signal,
            }
          : {
              ...firstProvider,
              [field]:
                field === 'signal'
                  ? new AbortController().signal
                  : field === 'baseUrl'
                    ? 'https://bob.invalid'
                    : 'bob',
            };
    const nextChat = field === 'service' ? { service } : {};
    const host = await mount(
      async () => ok({}),
      propsFor({}, changed),
      firstProvider,
    );
    try {
      await settle();
      await host.execute('ov help');
      await type(host.input, 'ov read terminal-draft');
      const commandRecord = host.records[0];
      await host.press('VikingBot');
      await host.press('First draft');
      assert.equal(changed.at(-1), 'Private draft from Alice');

      await host.render(propsFor(nextChat, changed), nextProvider);
      await settle();
      await host.press('Second draft');
      assert.equal(changed.at(-1), 'New draft from Bob');
      if (field === 'service') {
        await host.press('Terminal');
        assert.equal(host.input.value, 'ov read terminal-draft');
        assert.equal(host.records[0], commandRecord);
        assert.equal(host.records.length, 1);
      }
    } finally {
      await host.dispose();
    }
  });
}

test('equivalent provider options preserve unsent text', async () => {
  const changed = [];
  const firstProvider = providerConfig();
  const host = await mount(
    async () => ok({}),
    propsFor({}, changed),
    firstProvider,
  );
  try {
    await settle();
    await host.press('VikingBot');
    await host.press('First draft');
    await host.render(propsFor({}, changed), { ...firstProvider });
    await settle();
    // Remount the shortcut UI so its prompt replacement tracker no longer
    // owns Alice's text, while the Console retains the same chat identity.
    await host.render(
      { ...propsFor({}, changed), modes: ['command'] },
      firstProvider,
    );
    await host.render(propsFor({}, changed), firstProvider);
    await settle();
    await host.press('Second draft');
    assert.equal(
      changed.at(-1),
      'Private draft from Alice\nNew draft from Bob',
    );
  } finally {
    await host.dispose();
  }
});
