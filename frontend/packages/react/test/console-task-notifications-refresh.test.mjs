import assert from 'node:assert/strict';
import test from 'node:test';
import { initI18n } from '@openviking/react/i18n';
import { act } from './helpers/command-console-dom.mjs';
import { ok, mount } from './helpers/console-dom.mjs';

const service = {
  createSession: async () => ({ id: 'demo', title: 'Demo' }),
  listSessions: async () => [],
  loadMessages: async () => [],
  async removeSession() {},
  async *stream() {},
};
const tick = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

test('replacing tasks.notices.getContent refreshes notice title, description, and action immediately without polling', async () => {
  await initI18n('en');
  let queries = 0;
  const taskService = {
    getTask: (id) => {
      queries++;
      if (queries === 1) {
        return Promise.resolve({ id, status: 'running' });
      }
      return new Promise(() => {});
    },
  };
  const baseProps = {
    defaultMode: 'conversation',
    conversation: { slots: { composer: false } },
    chatOptions: {
      service,
      initialMessages: [
        {
          id: 'compile-answer',
          role: 'assistant',
          parts: [
            {
              type: 'tool',
              id: 'compile-call',
              name: 'compile',
              status: 'completed',
              tasks: [{ id: 'compile-task', kind: 'compile' }],
            },
          ],
        },
      ],
    },
  };
  const host = await mount(async () => ok({}), {
    ...baseProps,
    tasks: {
      service: taskService,
      notices: {
        getContent: () => ({
          title: 'First',
          description: 'First details',
          actions: [{ id: 'open-first', label: 'First Action' }],
        }),
      },
    },
  });
  try {
    await tick();
    const card = document.querySelector('.ov-task-notice-card');
    assert.ok(card);
    assert.match(card.textContent, /First/);
    assert.match(card.textContent, /First details/);
    assert.match(card.textContent, /First Action/);
    const queriesBefore = queries;

    await host.render({
      ...baseProps,
      tasks: {
        service: taskService,
        notices: {
          getContent: () => ({
            title: 'Second',
            description: 'Second details',
            actions: [{ id: 'open-second', label: 'Second Action' }],
          }),
        },
      },
    });
    await tick();
    const updatedCard = document.querySelector('.ov-task-notice-card');
    assert.ok(updatedCard);
    assert.equal(queries, queriesBefore);
    assert.match(updatedCard.textContent, /Second/);
    assert.match(updatedCard.textContent, /Second details/);
    assert.match(updatedCard.textContent, /Second Action/);
    assert.doesNotMatch(updatedCard.textContent, /First details/);
  } finally {
    await host.dispose();
  }
});
