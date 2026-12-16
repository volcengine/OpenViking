import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const { createChatController } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'bot-chat.js'))
);
const { buildVikingBotMessage } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'console-bot-message.js'))
);
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('an event received before cancellation prevents replay without notifying the UI', async () => {
  const inputs = [];
  let notifications = 0;
  const controller = createChatController(
    {
      createSession: async () => ({ id: 'session', title: 'Session' }),
      loadMessages: async () => [],
      async *stream(input) {
        inputs.push(input);
        if (inputs.length === 1) {
          queueMicrotask(() => void controller.abort());
          yield { type: 'text', text: 'Accepted', delta: true };
          return;
        }
        yield { type: 'complete', text: 'Answer' };
      },
    },
    { persistenceDisabled: true },
  );
  const stop = controller.start();
  try {
    assert.equal(
      await controller.send('First message', () => notifications++),
      false,
    );
    assert.equal(notifications, 0);
    assert.equal(await controller.send('Second message'), true);
    assert.equal(inputs[0].sessionId, inputs[1].sessionId);
    assert.equal(inputs[1].text, 'Second message');
  } finally {
    stop();
  }
});

const draft = (name) => ({
  text: name,
  attachments: [{ key: name, name: name + '.txt', uploadId: name }],
  references: [{ type: 'file', name, uri: 'viking://resources/' + name }],
});
const unknown = () =>
  Object.assign(new Error('transport stopped'), {
    code: 'BOT_DELIVERY_UNKNOWN',
  });

function assertBatch(input, names) {
  assert.deepEqual(
    input.attachments.map((item) => item.key),
    names,
  );
  assert.deepEqual(
    input.references.map((item) => item.name),
    names,
  );
  for (const text of ['first-input', 'second-input', 'third-input']) {
    assert.equal(
      input.text.split(text).length - 1,
      names.includes(text) ? 1 : 0,
    );
  }
  assert.doesNotMatch(
    input.text,
    /session not created|transport stopped|connection failed/,
  );
}

for (const outcome of [
  'session-error',
  'rejected',
  'unknown',
  'accepted',
  'iteration',
]) {
  test(`recovered input, attachments and references follow the delivery boundary (${outcome})`, async () => {
    let sessions = 0;
    const sent = [],
      ack = [],
      saved = [];
    const controller = createChatController(
      {
        async createSession() {
          if (++sessions === 1) throw new Error('session not created');
          if (sessions === 2 && outcome === 'session-error') throw unknown();
          return { id: 'next', title: 'Next' };
        },
        loadMessages: async () => saved.slice(),
        saveMessage: async (_id, message) => saved.push(message),
        async *stream(input, _signal, onAccepted) {
          sent.push(input);
          if (sent.length === 1 && outcome !== 'session-error') {
            if (outcome === 'accepted') onAccepted();
            if (outcome === 'iteration')
              yield { type: 'iteration', iteration: 1 };
            if (outcome === 'unknown') throw unknown();
            throw new Error('connection failed');
          }
          yield { type: 'complete', text: 'recovered' };
        },
      },
      {},
    );
    const stop = controller.start();
    try {
      const submit = (name) =>
        controller.send(draft(name), () => ack.push(name));
      assert.equal(await submit('first-input'), false);
      assert.equal(await submit('second-input'), false);
      const submitted = outcome !== 'session-error';
      assert.equal(sent.length, submitted ? 1 : 0);
      if (submitted) {
        assert.equal(controller.getSnapshot().sessionId, 'next');
        assertBatch(sent[0], ['first-input', 'second-input']);
      }
      const confirmed = ['accepted', 'iteration'].includes(outcome);
      assert.deepEqual(ack, confirmed ? ['second-input'] : []);
      assert.equal(await submit('third-input'), true);
      await tick();
      assert.equal(sessions, submitted ? 2 : 3);
      assert.equal(sent.length, submitted ? 2 : 1);
      const all = ['first-input', 'second-input', 'third-input'];
      assertBatch(
        sent.at(-1),
        ['rejected', 'session-error'].includes(outcome) ? all : ['third-input'],
      );
      assert.deepEqual(
        ack,
        confirmed ? ['second-input', 'third-input'] : ['third-input'],
      );
      assert.equal(new Set(saved.map((message) => message.id)).size, 4);
      assert.deepEqual(
        saved.map((message) => message.parts[0].text),
        [
          ...all.map((name) =>
            buildVikingBotMessage(name, draft(name).references),
          ),
          'recovered',
        ],
      );
      await controller.reload();
      assert.deepEqual(controller.getSnapshot().messages, saved);
      assert.equal(sent.length, submitted ? 2 : 1);
    } finally {
      stop();
    }
  });
}
