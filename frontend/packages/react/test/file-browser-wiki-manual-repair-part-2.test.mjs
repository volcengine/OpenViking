import {
  assert,
  button,
  click,
  documentBody,
  file,
  mountWikiFile,
  pending,
  setEditor,
  settle,
  test,
  waitForEditor,
} from './file-browser-wiki-manual-repair-fixture.mjs';

test('a raw evidence change after editor loading blocks the manual save and retains the draft', async () => {
  const content = (evidence) =>
    `${documentBody}\n<!-- CONFLICTS_CONTENT\n${JSON.stringify({ ...pending, evidence })}\n-->`;
  const fixture = await mountWikiFile(
    undefined,
    undefined,
    undefined,
    content('original'),
  );
  try {
    await fixture.openDashboard();
    await click(fixture.pencil());
    const editor = await waitForEditor(fixture.view.container);
    await setEditor(editor, 'The process requires three approvals.');
    fixture.setContent(content('changed'));
    await click(button('Save', fixture.view.container));
    await settle();
    assert.equal(fixture.fetch.countOf('/api/v1/content/write'), 0);
    assert.equal(fixture.activeTab(), file);
    assert.ok(editor.textContent.includes('three approvals'));
  } finally {
    await fixture.view.unmount();
  }
});
