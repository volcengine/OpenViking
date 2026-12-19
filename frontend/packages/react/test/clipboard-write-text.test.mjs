import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import './helpers/browser-env.mjs';

const load = (name) =>
  import(pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, `${name}.js`)));
const { writeTextToClipboard } = await load('clipboard');

/** 内网 http 地址上浏览器不暴露异步剪贴板。Plain-http origins expose no API. */
const withoutClipboard = () => {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: undefined,
  });
};

const withClipboard = (writeText) => {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
};

/** 记录 execCommand 实际看到的选中文本。Records the value execCommand copies. */
const stubExecCommand = (result) => {
  const original = document.execCommand;
  const calls = [];
  document.execCommand = (command) => {
    const field = document.activeElement;
    calls.push({
      command,
      value: field instanceof HTMLTextAreaElement ? field.value : undefined,
    });
    return result;
  };
  return {
    calls,
    restore: () => {
      document.execCommand = original;
    },
  };
};

test('falls back to the hidden field where the async clipboard API is missing', async () => {
  withoutClipboard();
  const exec = stubExecCommand(true);
  const trigger = document.createElement('button');
  document.body.append(trigger);
  trigger.focus();
  try {
    await writeTextToClipboard('viking://resources/docs/packages');
    assert.equal(exec.calls.length, 1);
    assert.equal(exec.calls[0].command, 'copy');
    assert.equal(exec.calls[0].value, 'viking://resources/docs/packages');
    assert.equal(document.querySelector('textarea'), null);
    assert.equal(document.activeElement, trigger);
  } finally {
    exec.restore();
    trigger.remove();
  }
});

test('falls back when the async write rejects', async () => {
  withClipboard(async () => {
    throw new Error('NotAllowedError');
  });
  const exec = stubExecCommand(true);
  try {
    await writeTextToClipboard('viking://resources/docs/packages');
    assert.equal(exec.calls.length, 1);
  } finally {
    exec.restore();
  }
});

test('prefers the async API and leaves the fallback untouched', async () => {
  const written = [];
  withClipboard(async (value) => {
    written.push(value);
  });
  const exec = stubExecCommand(true);
  try {
    await writeTextToClipboard('viking://resources/docs/packages');
    assert.deepEqual(written, ['viking://resources/docs/packages']);
    assert.equal(exec.calls.length, 0);
  } finally {
    exec.restore();
  }
});

test('reports a rejected write when both paths fail', async () => {
  withoutClipboard();
  const exec = stubExecCommand(false);
  try {
    await assert.rejects(
      writeTextToClipboard('viking://resources/docs/packages'),
      /Clipboard write failed/,
    );
    assert.equal(exec.calls.length, 1);
    assert.equal(document.querySelector('textarea'), null);
  } finally {
    exec.restore();
  }
});
