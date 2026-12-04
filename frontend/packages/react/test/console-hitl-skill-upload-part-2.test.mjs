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

test('Skill upload shows local validation in a Toast and preserves the server error in a Notification', async () => {
  const uploads = [];
  const view = await mountHitl([card('compile_skill', 'Compile Skill')], {
    locale: 'en-US',
    fetch: async (input, options) => {
      if (new URL(input).pathname === '/api/v1/skills') {
        uploads.push(JSON.parse(options.body).data);
        return Response.json(
          {
            status: 'error',
            error: { code: 'INVALID_ARGUMENT', message: 'Missing skill name' },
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
        fileInput.dispatchEvent(new window.Event('change', { bubbles: true }));
      });
    await choose({ name: 'other.md' });
    assert.match(
      toastContent()?.textContent ?? '',
      /Select one file named SKILL\.md/,
    );
    assert.equal(action('.ov-viking-bot__compile-skill-upload').disabled, true);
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
    assert.equal(action('.ov-viking-bot__compile-skill-upload').disabled, true);
    await choose(file);
    await click(action('.ov-viking-bot__compile-skill-upload'));
    assert.match(
      upload.querySelector('[role="status"]').textContent,
      /Uploading/,
    );
    assert.equal(remove(), null);
    await act(async () =>
      document.activeElement.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    assert.equal(
      document.querySelector('.ov-viking-bot__compile-skill-upload'),
      upload,
    );
    await act(async () => finishRead('Skill without frontmatter'));
    await settle();
    assert.equal(
      document.querySelectorAll('.arco-notification-error').length,
      1,
    );
    assert.match(notificationError().textContent, /Missing skill name/);
    assert.match(notificationError().textContent, /Copy error/i);
    assert.deepEqual(uploads, ['Skill without frontmatter']);
    assert.equal(
      action('.ov-viking-bot__compile-skill-upload').disabled,
      false,
    );
    assert.equal(view.requests.length, 1);
  } finally {
    await view.unmount();
  }
});

test('an uploaded Skill is revealed in the picker before the selection is applied', async () => {
  const folder = 'viking://agent/skills/new-skill';
  const uri = folder + '/SKILL.md';
  const listings = {
    'viking://': [{ uri: 'viking://agent', isDir: true }],
    'viking://agent': [{ uri: 'viking://agent/skills', isDir: true }],
    'viking://agent/skills': [{ uri: folder, isDir: true }],
    [folder]: [{ uri, isDir: false }],
  };
  const view = await mountHitl([card('compile_skill', 'Compile Skill')], {
    locale: 'en-US',
    fetch: async (input) => {
      const url = new URL(input);
      const result =
        url.pathname === '/api/v1/skills'
          ? { root_uri: folder }
          : (listings[url.searchParams.get('uri')] ?? []);
      return Response.json({ status: 'ok', result });
    },
  });
  try {
    await view.start();
    const trigger = view.container.querySelector('[aria-haspopup="dialog"]');
    await click(trigger);
    const panel = document.querySelector('.arco-modal');
    const mask = document.querySelector('.arco-modal-mask');
    const picker = () => document.querySelector('.ov-viking-bot__skill-picker');
    await input(picker().querySelector('input[type="search"]'), 'old search');
    await click(
      [...picker().querySelectorAll('button')].find(
        (button) => button.textContent === 'Add Skill',
      ),
    );
    const upload = document.querySelector(
      '.ov-viking-bot__compile-skill-upload',
    );
    const fileInput = upload.querySelector('input[type="file"]');
    await act(async () => {
      Object.defineProperty(fileInput, 'files', {
        value: [
          { name: 'SKILL.md', size: 20, text: async () => '# New skill' },
        ],
      });
      fileInput.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    await click(
      [...upload.querySelectorAll('button')].find(
        (button) => button.textContent === 'Confirm',
      ),
    );
    await settle();
    assert.equal(document.querySelector('.arco-modal'), panel);
    assert.equal(document.querySelector('.arco-modal-mask'), mask);
    assert.equal(picker().querySelector('input[type="search"]').value, '');
    assert.ok(
      picker()
        .querySelector('.ov-context-picker__selection')
        .textContent.includes(uri),
    );
    assert.ok(
      picker().querySelector(
        '[role=treeitem][aria-label="SKILL.md"][aria-selected="true"]',
      ),
    );
    assert.ok(!trigger.textContent.includes(uri));

    await click(
      picker().querySelector('.ov-context-picker__actions button:last-child'),
    );
    assert.equal(picker(), null);
    assert.equal(trigger.textContent, 'viking://agent/.../SKILL.md');
  } finally {
    await view.unmount();
  }
});
