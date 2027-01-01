import { assertResourcePathLinks } from './helpers/assert-resource-path-links.mjs';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { withBundledPreview } from './helpers/bundled-preview.mjs';

test('file links navigate through FileBrowser while keeping external links native and standalone openUri intact', () =>
  withBundledPreview('file-preview-file-links', async (dom) => {
    const { document } = dom.window;
    const evidence = () => dom.window.fileLinksEvidence;
    async function waitFor(predicate) {
      for (let attempt = 0; attempt < 400; attempt++) {
        if (predicate()) return;
        await delay(20);
      }
      assert.fail('File preview did not become ready');
    }
    const link = (section, label) =>
      [...document.querySelectorAll(`#${section} a`)].find(
        (node) => node.textContent === label,
      );
    await waitFor(
      () =>
        link('standalone-file', 'Absolute resource') &&
        link('browser-file', '记忆根目录'),
    );

    for (const [index, [label, target]] of [
      ['Absolute resource', 'viking://resources/guide.md'],
      ['Web reference', 'https://example.com/reference'],
    ].entries()) {
      const event = new dom.window.MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        button: 0,
      });
      link('standalone-file', label).dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
      await waitFor(() => evidence().file.length === index + 1);
      assert.equal(evidence().file[index], target);
    }

    const webFileLink = link('browser-file', 'Web reference');
    assert.equal(
      webFileLink?.getAttribute('href'),
      'https://example.com/reference',
    );
    assert.equal(webFileLink?.getAttribute('target'), '_blank');
    assert.equal(link('browser-file', 'Unsafe')?.getAttribute('href'), null);

    const scrollsBefore = evidence().scrolled.length;
    link('browser-file', 'Same document').click();
    await waitFor(() => evidence().scrolled.length > scrollsBefore);
    assert.match(evidence().scrolled.at(-1), /wiki-details$/);

    link('browser-file', '记忆根目录').click();
    await waitFor(() =>
      evidence().reads.includes(
        'viking://resources/sample-reader_wiki/entity/sample-reader用户记忆根目录.md',
      ),
    );
    await waitFor(() =>
      document.querySelector(
        '#browser-file [data-file-tree-row-id="viking://resources/sample-reader_wiki/entity/sample-reader用户记忆根目录.md"][aria-selected="true"]',
      ),
    );

    document
      .querySelector(
        '#browser-file [data-file-tree-row-id="viking://resources/sample-reader_wiki/index.md"]',
      )
      .click();
    await waitFor(() => link('browser-file', '赏析'));
    link('browser-file', '赏析').click();
    await waitFor(() => link('browser-file', '孙悟空'));
    link('browser-file', '孙悟空').click();
    await waitFor(() =>
      evidence().reads.includes(
        'viking://resources/sample-reader_wiki/entity/孙悟空.md',
      ),
    );

    document
      .querySelector(
        '#browser-file [data-file-tree-row-id="viking://resources/sample-reader_wiki/index.md"]',
      )
      .click();
    await waitFor(() => link('browser-file', 'Sources'));
    link('browser-file', 'Sources').click();
    await waitFor(() =>
      evidence().reads.includes('viking://user/sample-reader'),
    );

    // An escaped slash must stay inside its segment: `a%2Fb.md` is one file, not `a/b.md`.
    document
      .querySelector(
        '#browser-file [data-file-tree-row-id="viking://resources/sample-reader_wiki/index.md"]',
      )
      .click();
    await waitFor(() => link('browser-file', 'Encoded slash'));
    const readsBeforeSlash = evidence().reads.length;
    link('browser-file', 'Encoded slash').click();
    await waitFor(() =>
      evidence()
        .reads.slice(readsBeforeSlash)
        .some((uri) => uri.startsWith('viking://resources/a')),
    );
    const slashReads = evidence().reads.slice(readsBeforeSlash);
    assert.equal(
      slashReads.some((uri) => uri === 'viking://resources/a/b.md'),
      false,
      'the escaped slash must not be decoded into a real path separator',
    );

    // A double-encoded slash is a different resource from a single-encoded one.
    document
      .querySelector(
        '#browser-file [data-file-tree-row-id="viking://resources/sample-reader_wiki/index.md"]',
      )
      .click();
    await waitFor(() => link('browser-file', 'Double encoded slash'));
    const readsBeforeDouble = evidence().reads.length;
    link('browser-file', 'Double encoded slash').click();
    await waitFor(() => evidence().reads.length > readsBeforeDouble);
    const doubleReads = evidence().reads.slice(readsBeforeDouble);
    assert.equal(
      doubleReads.some((uri) => uri === 'viking://resources/a%2Fb.md'),
      false,
      'a%252Fb.md must not collapse into a%2Fb.md',
    );

    // An escaped space decodes within its segment.
    document
      .querySelector(
        '#browser-file [data-file-tree-row-id="viking://resources/sample-reader_wiki/index.md"]',
      )
      .click();
    await waitFor(() => link('browser-file', 'Encoded space'));
    link('browser-file', 'Encoded space').click();
    await waitFor(() =>
      evidence().reads.includes('viking://resources/child folder/note.md'),
    );

    // A cross-document fragment opens the file and then locates the anchor in its body.
    document
      .querySelector(
        '#browser-file [data-file-tree-row-id="viking://resources/sample-reader_wiki/index.md"]',
      )
      .click();
    await waitFor(() => link('browser-file', 'Cross document anchor'));
    const scrollsBeforeCross = evidence().scrolled.length;
    const readsBeforeCross = evidence().reads.length;
    link('browser-file', 'Cross document anchor').click();
    await waitFor(() =>
      evidence()
        .reads.slice(readsBeforeCross)
        .includes(
          'viking://resources/sample-reader_wiki/analysis/三打白骨精艺术赏析.md',
        ),
    );
    await waitFor(() => evidence().scrolled.length > scrollsBeforeCross);
    assert.match(evidence().scrolled.at(-1), /install$/);

    // The delayed target proves the anchor waits for the body: the file is read, then the
    // element that only exists in the late response gets located.
    document
      .querySelector(
        '#browser-file [data-file-tree-row-id="viking://resources/sample-reader_wiki/index.md"]',
      )
      .click();
    await waitFor(() => link('browser-file', 'Delayed anchor'));
    const scrollsBeforeDelayed = evidence().scrolled.length;
    const readsBeforeDelayed = evidence().reads.length;
    link('browser-file', 'Delayed anchor').click();
    await waitFor(() =>
      evidence()
        .reads.slice(readsBeforeDelayed)
        .includes('viking://resources/sample-reader_wiki/concept/delayed.md'),
    );
    await waitFor(() => evidence().scrolled.length > scrollsBeforeDelayed);
    assert.match(evidence().scrolled.at(-1), /late-anchor$/);

    // A query-only target stays on the current file instead of resolving to its directory.
    document
      .querySelector(
        '#browser-file [data-file-tree-row-id="viking://resources/sample-reader_wiki/index.md"]',
      )
      .click();
    await waitFor(() => link('browser-file', 'Query only'));
    // Reopening the same file needs no new read, so the assertion is on the selection and
    // the visible body rather than on a read count.
    link('browser-file', 'Query only').click();
    await delay(300);
    assert.equal(
      document
        .querySelector(
          '#browser-file [data-file-tree-row-id][aria-selected="true"]',
        )
        ?.getAttribute('data-file-tree-row-id'),
      'viking://resources/sample-reader_wiki/index.md',
      'a query-only link keeps the current file selected',
    );

    await assertResourcePathLinks({ document, link, waitFor, evidence });
  }));
