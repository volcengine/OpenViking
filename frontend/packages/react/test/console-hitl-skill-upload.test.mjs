import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { act } from 'react';
import {
  initHitlI18n,
  card,
  click,
  input,
  mountHitl,
  settle,
} from './helpers/console-hitl.mjs';
import { notificationError, toastContent } from './helpers/feedback-dom.mjs';

beforeEach(() => initHitlI18n('en'));

const systemRoot = 'viking://system';
const systemSkill = `${systemRoot}/compile/example-skills/llm-wiki/SKILL.md`;
const relativePatterns = [
  '**/*[lL][lL][mM]-[wW][iI][kK][iI]/[sS][kK][iI][lL][lL].[mM][dD]*/SKILL.md',
  '**/*[lL][lL][mM]-[wW][iI][kK][iI]*/SKILL.md',
];
const skillSearchRoots = [
  systemRoot,
  'viking://~/skills',
  'viking://agent/skills',
];

test('Skill selection and upload retain one modal and mask when switching back and forth', async () => {
  const view = await mountHitl([card('compile_skill', 'Compile Skill')], {
    locale: 'en-US',
    fetch: async () => Response.json({ status: 'ok', result: [] }),
  });
  try {
    await view.start();
    await click(view.container.querySelector('[aria-haspopup="dialog"]'));
    const panel = document.querySelector('.arco-modal');
    const mask = document.querySelector('.arco-modal-mask');
    await input(panel.querySelector('input[type="search"]'), 'my skill');
    for (const close of ['Back', 'Cancel']) {
      await click(
        [...panel.querySelectorAll('button')].find(
          (button) => button.textContent === 'Add Skill',
        ),
      );
      assert.equal(document.querySelector('.arco-modal'), panel);
      assert.equal(document.querySelector('.arco-modal-mask'), mask);
      assert.equal(document.querySelectorAll('[aria-modal="true"]').length, 1);
      assert.match(panel.textContent, /Upload a Skill file/);
      await click(
        close === 'Back'
          ? panel.querySelector('[aria-label="Back"]')
          : [...panel.querySelectorAll('button')].find(
              (button) => button.textContent === 'Cancel',
            ),
      );
      assert.equal(document.querySelector('.arco-modal'), panel);
      assert.equal(document.querySelector('.arco-modal-mask'), mask);
      assert.equal(
        panel.querySelector('input[type="search"]').value,
        'my skill',
      );
    }
  } finally {
    await view.unmount();
  }
});

for (const [
  keyword,
  patterns,
  roots = skillSearchRoots,
  skill = systemSkill,
] of [
  ['llm', ['**/*[lL][lL][mM]*/SKILL.md']],
  ['LLM', ['**/*[lL][lL][mM]*/SKILL.md']],
  ['SKILL.md', ['**/SKILL.md']],
  [
    'llm/SKILL.md',
    [
      '**/*[lL][lL][mM]/[sS][kK][iI][lL][lL].[mM][dD]*/SKILL.md',
      '**/*[lL][lL][mM]*/SKILL.md',
    ],
  ],
  ...[
    [systemRoot, systemSkill],
    ['viking://agent/skills', 'viking://agent/skills/llm-wiki/SKILL.md'],
    [
      'viking://user/alice/skills',
      'viking://user/alice/skills/llm-wiki/SKILL.md',
    ],
  ].map(([root, skill]) => {
    const patterns =
      root === systemRoot
        ? [
            '**/*[cC][oO][mM][pP][iI][lL][eE]/[eE][xX][aA][mM][pP][lL][eE]-[sS][kK][iI][lL][lL][sS]/' +
              relativePatterns[0].slice('**/*'.length),
            '**/*[cC][oO][mM][pP][iI][lL][eE]/[eE][xX][aA][mM][pP][lL][eE]-[sS][kK][iI][lL][lL][sS]/' +
              relativePatterns[1].slice('**/*'.length),
          ]
        : relativePatterns;
    return [skill, patterns, [root], skill];
  }),
]) {
  test(`the compile Skill picker can select the Skill when searching for ${keyword}`, async () => {
    const requests = [];
    const view = await mountHitl([card('compile_skill', 'Compile Skill')], {
      locale: 'en-US',
      fetch: async (url, options) => {
        if (new URL(url).pathname !== '/api/v1/search/glob') {
          return Response.json({ status: 'ok', result: [] });
        }
        const body = JSON.parse(options.body);
        requests.push({ ...body, method: options.method });
        if (body.uri === 'viking://~/skills') {
          return Response.json(
            {
              status: 'error',
              error: { code: 'NOT_FOUND', message: 'Missing skills' },
            },
            { status: 404 },
          );
        }
        return Response.json({
          status: 'ok',
          result: {
            matches:
              body.uri === roots[0] && body.pattern === patterns.at(-1)
                ? [skill]
                : [],
          },
        });
      },
    });
    try {
      await view.start();
      await click(view.container.querySelector('[aria-haspopup="dialog"]'));
      const picker = document.querySelector('.ov-context-picker');
      await input(picker.querySelector('input[type="search"]'), keyword);
      await act(async () => new Promise((resolve) => setTimeout(resolve, 350)));

      assert.deepEqual(
        requests,
        roots.flatMap((uri) =>
          patterns.map((pattern) => ({
            uri,
            pattern,
            node_limit: 256,
            method: 'POST',
          })),
        ),
      );
      const choice = picker.querySelector(
        '[role=treeitem][aria-label="SKILL.md"]',
      );
      assert.ok(choice);
      await click(choice);
      assert.equal(choice.getAttribute('aria-selected'), 'true');
    } finally {
      await view.unmount();
    }
  });
}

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
