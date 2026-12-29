import {
  act,
  assert,
  card,
  click,
  input,
  mountHitl,
  notificationError,
  settle,
  test,
  toastContent,
} from './console-hitl-skill-upload-fixture.mjs';

for (const [userId, target] of [
  [undefined, {}],
  ['personal/id', { target_uri: 'viking://user/personal%2Fid/skills' }],
]) {
  test(`Skill upload validates the file, preserves the server error and targets the personal directory (${userId ?? 'default'})`, async () => {
    const uploads = [];
    const view = await mountHitl([card('compile_skill', 'Compile Skill')], {
      locale: 'en-US',
      requestOptions: { userId },
      fetch: async (input, options) => {
        if (new URL(input).pathname === '/api/v1/skills') {
          uploads.push(JSON.parse(options.body));
          return Response.json(
            {
              status: 'error',
              error: {
                code: 'INVALID_ARGUMENT',
                message: 'Missing skill name',
              },
            },
            { status: 400 },
          );
        }
        return Response.json({ status: 'ok', result: [] });
      },
    });
    try {
      await view.start();
      await click(view.container.querySelector('[aria-haspopup="dialog"]'));
      const action = (selector) =>
        [...document.querySelectorAll(`${selector} button`)].find(
          (button) =>
            button.textContent ===
            (selector === '.ov-context-picker' ? 'Add Skill' : 'Confirm'),
        );
      await click(action('.ov-context-picker'));
      const fileInput = document.querySelector('input[type="file"]');
      const choose = (file) =>
        act(async () => {
          Object.defineProperty(fileInput, 'files', {
            configurable: true,
            value: [file],
          });
          fileInput.dispatchEvent(
            new window.Event('change', { bubbles: true }),
          );
        });
      await choose({ name: 'other.md' });
      assert.match(
        toastContent()?.textContent ?? '',
        /Select one file named SKILL\.md/,
      );
      assert.equal(
        action('.ov-viking-bot__compile-skill-upload').disabled,
        true,
      );
      assert.deepEqual(uploads, []);

      let finishRead;
      const file = {
        name: 'SKILL.md',
        size: 112200,
        text: () =>
          new Promise((resolve) => {
            finishRead = resolve;
          }),
      };
      await choose(file);
      const upload = document.querySelector(
        '.ov-viking-bot__compile-skill-upload',
      );
      const remove = () => upload.querySelector('[aria-label="Remove file"]');
      assert.match(upload.textContent, /SKILL\.md109\.57 KB/);
      await click(remove());
      assert.ok(upload.querySelector('.ov-viking-bot__compile-skill-drop'));
      assert.equal(
        action('.ov-viking-bot__compile-skill-upload').disabled,
        true,
      );
      await choose(file);
      await click(action('.ov-viking-bot__compile-skill-upload'));
      assert.match(
        upload.querySelector('[role="status"]').textContent,
        /Uploading/,
      );
      assert.ok(!remove());
      await act(async () =>
        document.activeElement.dispatchEvent(
          new window.KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
      assert.ok(
        document.querySelector('.ov-viking-bot__compile-skill-upload') ===
          upload,
      );
      await act(async () => finishRead('Skill without frontmatter'));
      await settle();
      assert.equal(
        document.querySelectorAll('.ov-notification--error').length,
        1,
      );
      assert.match(notificationError().textContent, /Missing skill name/);
      assert.match(notificationError().textContent, /Copy error/i);
      assert.deepEqual(uploads, [
        { data: 'Skill without frontmatter', wait: true, ...target },
      ]);
      assert.equal(
        action('.ov-viking-bot__compile-skill-upload').disabled,
        false,
      );
      assert.equal(view.requests.length, 1);
    } finally {
      await view.unmount();
    }
  });
}
