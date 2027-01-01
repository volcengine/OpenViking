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

for (const [status, type] of [
  ['completed', 'success'],
  ['failed', 'error'],
]) {
  test(`suppressed compile notice keeps polling and appears when ${status}`, async () => {
    let finish;
    let queries = 0;
    const host = await mount(async () => ok({}), {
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
      tasks: {
        service: {
          getTask: () => {
            queries++;
            return new Promise((resolve) => {
              finish = resolve;
            });
          },
        },
        notices: {
          getContent: ({ task }) =>
            task.kind === 'compile' &&
            !['completed', 'failed'].includes(task.status)
              ? null
              : undefined,
        },
      },
    });
    try {
      await tick();
      assert.ok(queries > 0, 'hidden notices must not stop task polling');
      assert.equal(document.querySelectorAll('.ov-task-notice-card').length, 0);
      await act(async () => finish({ id: 'compile-task', status }));
      assert.ok(
        document.querySelector(`.ov-task-notice-card.ov-notification--${type}`),
      );
    } finally {
      await host.dispose();
    }
  });
}

for (const [status, type] of [
  ['completed', 'success'],
  ['failed', 'error'],
  ['cancelled', 'info'],
]) {
  test(`Bot tool task notification changes from loading to ${type} for ${status}`, async () => {
    let finish;
    const taskService = {
      getTask: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    };
    const host = await mount(async () => ok({ task_id: 'task' }), {
      defaultMode: 'conversation',
      conversation: { slots: { composer: false } },
      chatOptions: {
        service,
        initialMessages: [
          {
            id: 'tool-answer',
            role: 'assistant',
            parts: [
              {
                type: 'tool',
                id: 'skill-call',
                name: 'add-skill',
                status: 'completed',
                tasks: [{ id: 'task', kind: 'skill' }],
              },
            ],
          },
        ],
      },
      tasks: { service: taskService },
    });
    try {
      await tick();
      const card = document.querySelector(
        '.ov-task-notice-card.ov-notification--loading',
      );
      assert.ok(card);
      assert.equal(card.getAttribute('aria-busy'), 'true');
      await act(async () => finish({ id: 'task', status }));
      assert.equal(card.classList.contains(`ov-notification--${type}`), true);
      assert.equal(document.querySelectorAll('.ov-task-notice-card').length, 1);
      assert.equal(card.classList.contains('ov-notification--loading'), false);
      assert.equal(card.getAttribute('aria-busy'), null);
    } finally {
      await host.dispose();
    }
  });
}

test('lets the host handle compile notices without suppressing other tool tasks', async () => {
  await initI18n('en');
  const delegated = new Set();
  const host = await mount(async () => ok({ task_id: 'unused' }), {
    defaultMode: 'conversation',
    conversation: { slots: { composer: false } },
    chatOptions: {
      service,
      initialMessages: [
        {
          id: 'tool-answer',
          role: 'assistant',
          parts: ['compile', 'skill'].map((kind) => ({
            type: 'tool',
            id: kind,
            name: kind === 'compile' ? 'compile' : 'add-skill',
            status: 'completed',
            tasks: [{ id: kind, kind }],
          })),
        },
      ],
    },
    tasks: {
      service: { getTask: async (id) => ({ id, status: 'running' }) },
      notices: {
        delegate(task) {
          if (task.kind !== 'compile') return false;
          delegated.add(task.id);
          return true;
        },
      },
    },
  });
  try {
    await tick();
    assert.deepEqual([...delegated], ['compile']);
    const notices = [...document.querySelectorAll('.ov-task-notice-card')];
    assert.equal(notices.length, 1);
    assert.match(notices[0].textContent, /Importing skill/i);
  } finally {
    await host.dispose();
  }
});
