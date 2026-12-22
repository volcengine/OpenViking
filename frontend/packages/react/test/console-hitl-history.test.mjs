import assert from 'node:assert/strict';
import test from 'node:test';
import { act, h, mount } from './helpers/monitoring-dom.mjs';
import { runtime as r } from './helpers/monitoring.mjs';

test('a verified historical card can be answered after switching sessions or remounting', async () => {
  let props;
  const requests = [];
  const memoryCommits = [];
  const messages = [
    {
      id: 'user',
      role: 'user',
      parts: [{ type: 'text', text: 'Create a wiki' }],
    },
    {
      id: 'reply',
      role: 'assistant',
      parts: [
        { type: 'text', text: 'Which name should I use?' },
        {
          type: 'tool',
          id: 'call',
          name: 'request_user_input',
          server: 'openviking-mcp',
          status: 'completed',
          output: JSON.stringify({
            schema_version: '1.0',
            cards: [{ card_type: 'compile_name', title: 'Name', payload: {} }],
          }),
        },
      ],
    },
  ];
  const service = {
    listSessions: async () => [],
    async commitSession(id) {
      memoryCommits.push(id);
      return { status: 'accepted', taskId: 'memory-task' };
    },
    async *watchMessages(id) {
      yield {
        messages,
        status: 'idle',
        restoredResponseComplete: id === 'completed',
      };
    },
    async *stream(request) {
      requests.push(request);
      yield { type: 'complete', text: 'Done' };
    },
  };
  function Host({ scope = 'original' }) {
    props = r.useConversation(
      {
        scopeKey: scope,
        chatOptions: {
          service,
          autoMemoryCommit: { recoveryKey: scope },
        },
      },
      () => {},
    );
    return null;
  }
  const select = (id) => act(async () => props.sessions.onActiveChange(id));
  const app = await mount(h(Host));
  try {
    await select('completed');
    assert.equal(props.interaction.request.kind, 'text');
    await select('unverified');
    assert.equal(props.interaction, undefined);
    assert.deepEqual(memoryCommits, []);
    await app.render(h(Host, { scope: 'fresh-controller' }));
    await select('completed');
    assert.equal(props.interaction.request.kind, 'text');
    await act(() =>
      props.interaction.onSubmit({ kind: 'text', value: 'My Wiki' }),
    );
    assert.equal(requests.length, 1);
    assert.match(requests[0].text, /My Wiki/);
  } finally {
    await app.dispose();
  }
});

for (const initial of ['interrupted', 'complete']) {
  test(`${initial} history stays readable without reactivating unverified HITL`, async () => {
    let props,
      terminal = initial,
      calls = 0;
    const saved = [];
    const service = {
      createSession: async () => ({ id: 'session', title: 'Session' }),
      listSessions: async () => [],
      removeSession: async () => {},
      loadMessages: async () => structuredClone(saved),
      saveMessage: async (_, message) => saved.push(structuredClone(message)),
      async *stream() {
        yield {
          type: 'tool',
          part: {
            type: 'tool',
            id: `call-${++calls}`,
            name: 'request_user_input',
            server: 'openviking-mcp',
            status: 'completed',
            output: JSON.stringify({
              schema_version: '1.0',
              cards: [
                { card_type: 'compile_name', title: 'Name', payload: {} },
              ],
            }),
          },
        };
        yield { type: terminal };
      },
    };
    function Host({ scope = 'original' }) {
      props = r.useConversation(
        { scopeKey: scope, chatOptions: { service } },
        () => {},
      );
      return null;
    }
    const send = () =>
      act(async () => props.onSend({ text: 'Create a wiki', attachments: [] }));
    const select = () =>
      act(async () => props.sessions.onActiveChange('session'));
    const app = await mount(h(Host));
    try {
      await send();
      assert.equal(Boolean(props.interaction), initial === 'complete');
      if (initial === 'complete')
        await act(() =>
          props.interaction.onSubmit({ kind: 'text', value: 'My Wiki' }),
        );
      assert.ok(
        saved.some((message) =>
          message.parts.some(
            (part) => part.type === 'tool' && part.status === 'completed',
          ),
        ),
      );
      await select();
      assert.equal(props.interaction, undefined);
      assert.equal(props.messages.length, saved.length);
      if (initial === 'complete')
        assert.deepEqual(
          props.messages.find((message) => message.answerSummary).answerSummary,
          [{ label: 'Name', value: 'My Wiki' }],
        );
      await app.render(h(Host, { scope: 'fresh-controller' }));
      await select();
      assert.equal(props.interaction, undefined);
      assert.equal(props.messages.length, saved.length);
      terminal = 'complete';
      await send();
      assert.equal(props.interaction.request.kind, 'text');
    } finally {
      await app.dispose();
    }
  });
}
