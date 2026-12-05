import assert from 'node:assert/strict';

import test from 'node:test';

import { join } from 'node:path';

import { pathToFileURL } from 'node:url';

const { createChatController } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'bot-chat.js'))
);

const tick = () => new Promise((resolve) => setImmediate(resolve));

export { assert, createChatController, test, tick };
