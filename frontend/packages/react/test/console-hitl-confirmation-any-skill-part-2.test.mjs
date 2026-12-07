import {
  assert,
  cards,
  mountHitl,
  ok,
  recordingFetch,
  test,
} from './console-hitl-confirmation-any-skill-fixture.mjs';

test('a URI row collapses by level while other values stay as typed', async () => {
  const fetch = recordingFetch(({ uri }) => ok({ uri, isDir: true }));
  const view = await mountHitl(cards, { fetch, locale: 'en-US' });
  try {
    await view.start();
    const rows = [
      ...view.container.querySelectorAll(
        '.ov-viking-bot__confirmation-values > div',
      ),
    ];
    // Rows are labelled with the built-in titles, not the card titles.
    const rowOf = (label) =>
      rows.find((row) =>
        (row.querySelector('dt')?.textContent ?? '').includes(label),
      );
    // A row that shows a URI collapses whole levels once it runs out of width.
    assert.ok(
      rowOf('Output directory')?.querySelector('.ov-middle-ellipsis-path'),
    );
    // A row that shows a name stays plain text: the skill row shows its label and
    // the task row shows the typed name.
    assert.equal(
      rowOf('Compile skill')?.querySelector('.ov-middle-ellipsis-path'),
      null,
    );
    assert.equal(
      rowOf('Compile skill')?.querySelector('dd')?.textContent,
      'Wiki',
    );
    assert.equal(
      rowOf('Task name')?.querySelector('.ov-middle-ellipsis-path'),
      null,
    );
    assert.equal(rowOf('Task name')?.querySelector('dd')?.textContent, 'notes');
  } finally {
    await view.unmount();
  }
});
