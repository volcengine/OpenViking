import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import './helpers/module-dom.mjs';

const { createChatController } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'bot-chat.js'))
);
const { latestCommitTurn } = await import(
  pathToFileURL(
    join(process.env.OV_UI_TEST_HOOKS, 'latest-memory-commit-turn.js'),
  )
);
const tick = () => new Promise((resolve) => setImmediate(resolve));

for (const [taskFound, toolOnly] of [
  [true, false],
  [false, false],
  [false, true],
]) {
  test(`a confirmed retry ${taskFound ? 'reuses an accepted task' : 'retries a missing submission'}${toolOnly ? ' for a tool-only reply' : ''}`, async (t) => {
    Object.defineProperty(window.navigator, 'locks', {
      configurable: true,
      value: { request: async (_name, _options, run) => run() },
    });
    const originalStorage = Object.getOwnPropertyDescriptor(
      window,
      'localStorage',
    );
    const values = new Map();
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: {
        get length() {
          return values.size;
        },
        key: (index) => [...values.keys()][index] ?? null,
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => values.set(key, value),
        removeItem: (key) => values.delete(key),
      },
    });
    t.after(() => {
      delete window.navigator.locks;
      Object.defineProperty(window, 'localStorage', originalStorage);
    });
    let posts = 0;
    let availableTask;
    const initialMessages = [
      {
        id: 'answer',
        role: 'assistant',
        parts: toolOnly
          ? [
              {
                type: 'tool',
                id: 'read',
                name: 'read_file',
                status: 'completed',
              },
            ]
          : [{ type: 'text', text: 'Ready' }],
      },
    ];
    const service = {
      commitSession: async () => {
        posts += 1;
        if (posts === 1)
          throw new TypeError('Request did not reach the server');
        return { status: 'accepted', taskId: 'retry' };
      },
    };
    const makeController = () =>
      createChatController(
        service,
        {
          sessionId: 'test',
          initialMessages,
          autoMemoryCommit: { recoveryKey: 'test' },
        },
        undefined,
        undefined,
        undefined,
        undefined,
        async () => availableTask,
      );
    const first = makeController();
    const stopFirst = first.start();
    try {
      window.dispatchEvent(new window.Event('pagehide'));
      await tick();
      assert.equal(posts, 1);
    } finally {
      stopFirst();
    }
    await tick();
    const next = makeController();
    const stopNext = next.start();
    try {
      await tick();
      const signal = new AbortController().signal;
      assert.deepEqual(await next.commitSession('test', signal), {
        status: 'skipped',
        reason: 'submission_unconfirmed',
      });
      assert.equal(posts, 1);
      assert.equal(latestCommitTurn(initialMessages).id, 'answer');
      if (taskFound) {
        availableTask = {
          id: 'already-accepted',
          kind: 'memory',
          status: 'running',
        };
      }
      const result = await next.commitSession('test', signal, {
        retryUnconfirmed: true,
      });
      assert.deepEqual(result, {
        status: 'accepted',
        taskId: taskFound ? 'already-accepted' : 'retry',
      });
      assert.equal(posts, taskFound ? 1 : 2);
    } finally {
      stopNext();
    }
  });
}
