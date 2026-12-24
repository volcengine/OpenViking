import {
  assert,
  createChatController,
  test,
} from './bot-session-recovery-fixture.mjs';

test('an acknowledged reply recovered from persisted events replaces its live partial timeline', async () => {
  let submits = 0;
  const history = [
    {
      id: 'question',
      role: 'user',
      parts: [{ type: 'text', text: 'Question' }],
    },
    {
      id: 'reply',
      role: 'assistant',
      parts: [{ type: 'text', text: 'Complete reply' }],
    },
  ];
  const controller = createChatController(
    {
      createSession: async () => ({ id: 'session', title: 'Session' }),
      loadMessages: async () => [],
      async *stream() {
        submits++;
        yield { type: 'text', text: 'Partial reply', delta: false };
        yield {
          type: 'recovered-history',
          messages: history,
          outcome: 'completed',
        };
      },
    },
    { persistenceDisabled: true },
  );
  const stop = controller.start();
  try {
    assert.equal(await controller.send('Question'), true);
    assert.equal(submits, 1);
    assert.equal(controller.getSnapshot().status, 'idle');
    assert.equal(controller.getSnapshot().responseComplete, true);
    assert.deepEqual(controller.getSnapshot().messages, history);
  } finally {
    stop();
  }
});
