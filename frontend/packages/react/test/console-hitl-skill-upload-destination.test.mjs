import { key } from './helpers/command-console-dom.mjs';
import {
  act,
  settle,
  assert,
  card,
  click,
  input,
  mountHitl,
  test,
} from './console-hitl-skill-upload-fixture.mjs';

test('an uploaded Skill is revealed in the picker before the selection is applied', async () => {
  const folder = 'viking://agent/skills/new-skill';
  const uri = folder + '/SKILL.md';
  const requests = [];
  const listings = {
    'viking://': [{ uri: 'viking://agent', isDir: true }],
    'viking://agent': [{ uri: 'viking://agent/skills', isDir: true }],
    'viking://agent/skills': [{ uri: folder, isDir: true }],
    [folder]: [{ uri, isDir: false }],
  };
  const view = await mountHitl([card('compile_skill', 'Compile Skill')], {
    locale: 'en-US',
    fetch: async (input, init) => {
      const url = new URL(input);
      if (url.pathname === '/api/v1/skills') {
        requests.push([init.method, JSON.parse(init.body)]);
      }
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
    const destination = upload.querySelector('[role=combobox]');
    assert.ok(destination);
    assert.equal(
      document.getElementById(destination.getAttribute('aria-describedby'))
        ?.textContent,
      'viking://~/skills',
    );
    // Simulate a narrow panel without introducing a second tab stop.
    const path = destination.querySelector('.ov-middle-ellipsis-path__full');
    Object.defineProperties(path, {
      clientWidth: { value: 48, configurable: true },
      scrollWidth: { value: 160, configurable: true },
    });
    await act(async () => {
      window.dispatchEvent(new window.Event('resize'));
    });
    await act(async () => destination.focus());
    await settle();
    const fullPath = () =>
      [...document.querySelectorAll('[role="tooltip"]')].some(
        (node) => node.textContent === 'viking://~/skills',
      );
    assert.ok(fullPath());
    assert.ok(!destination.querySelector('[tabindex="0"]'));
    await key(destination, 'Escape');
    await act(async () => new Promise((resolve) => setTimeout(resolve, 150)));
    assert.ok(!fullPath());
    assert.ok(document.activeElement === destination && upload.isConnected);
    const openDirectory = async () => {
      await act(async () => destination.focus());
      await key(destination, 'ArrowDown');
      await settle();
      assert.equal(destination.getAttribute('aria-expanded'), 'true');
      assert.equal(document.activeElement.getAttribute('role'), 'option');
      assert.ok(
        destination
          .closest('.ov-dialog-content')
          .contains(document.activeElement),
        'Directory options stay inside the modal focus lock',
      );
    };
    await openDirectory();
    await key(document.activeElement, 'Escape');
    await settle();
    assert.equal(destination.getAttribute('aria-expanded'), 'false');
    assert.ok(document.activeElement === destination);
    assert.ok(upload.isConnected && mask.isConnected);
    await openDirectory();
    await key(document.activeElement, 'End');
    assert.equal(
      document.activeElement.getAttribute('aria-label'),
      'viking://agent/skills',
    );
    await key(document.activeElement, 'Enter');
    await settle();
    assert.equal(destination.getAttribute('aria-expanded'), 'false');
    assert.ok(document.activeElement === destination);
    assert.equal(
      document.getElementById(destination.getAttribute('aria-describedby'))
        ?.textContent,
      'viking://agent/skills',
    );
    assert.deepEqual(requests, []);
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
    assert.deepEqual(requests, [
      [
        'POST',
        {
          data: '# New skill',
          wait: true,
          target_uri: 'viking://agent/skills',
        },
      ],
    ]);
    assert.ok(document.querySelector('.arco-modal') === panel);
    assert.ok(document.querySelector('.arco-modal-mask') === mask);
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
    assert.ok(!picker());
    assert.equal(trigger.textContent, 'viking://agent/.../SKILL.md');
  } finally {
    await view.unmount();
  }
});
