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

    // `%2e%2e` is a dot segment once decoded, so it walks up exactly like `../`.
    document
      .querySelector(
        '#browser-file [data-file-tree-row-id="viking://resources/sample-reader_wiki/index.md"]',
      )
      .click();
    await waitFor(() => link('browser-file', 'Encoded dot'));
    const readsBeforeEncodedDot = evidence().reads.length;
    link('browser-file', 'Encoded dot').click();
    await waitFor(() => evidence().reads.length > readsBeforeEncodedDot);
    assert.equal(
      evidence()
        .reads.slice(readsBeforeEncodedDot)
        .includes('viking://resources/guide.md'),
      true,
      '%2e%2e/guide.md normalizes to resources/guide.md',
    );

    // The bare-origin form keeps its exact URI while still carrying the fragment.
    document
      .querySelector(
        '#browser-file [data-file-tree-row-id="viking://resources/sample-reader_wiki/index.md"]',
      )
      .click();
    await waitFor(() => link('browser-file', 'Root anchor'));
    const readsBeforeRootAnchor = evidence().reads.length;
    link('browser-file', 'Root anchor').click();
    await waitFor(() => evidence().reads.length > readsBeforeRootAnchor);
    assert.equal(
      evidence()
        .reads.slice(readsBeforeRootAnchor)
        .includes('viking://resources'),
      true,
      'the root resource keeps its exact value',
    );

    // Dot segments inside an absolute target collapse to the resource the tree knows.
    document
      .querySelector(
        '#browser-file [data-file-tree-row-id="viking://resources/sample-reader_wiki/index.md"]',
      )
      .click();
    await waitFor(() => link('browser-file', 'Dot path'));
    const readsBeforeDot = evidence().reads.length;
    link('browser-file', 'Dot path').click();
    await waitFor(() => evidence().reads.length > readsBeforeDot);
    assert.equal(
      evidence()
        .reads.slice(readsBeforeDot)
        .includes('viking://resources/guide.md'),
      true,
      'wiki/../guide.md normalizes to resources/guide.md',
    );

    // A target starting with `/` is rooted at the resource origin, not the current directory.
    document
      .querySelector(
        '#browser-file [data-file-tree-row-id="viking://resources/sample-reader_wiki/index.md"]',
      )
      .click();
    await waitFor(() => link('browser-file', 'Root relative'));
    const readsBeforeRoot = evidence().reads.length;
    link('browser-file', 'Root relative').click();
    await waitFor(() => evidence().reads.length > readsBeforeRoot);
    assert.equal(
      evidence()
        .reads.slice(readsBeforeRoot)
        .includes('viking://resources/root-level.md'),
      true,
      'a leading slash resolves from the resource origin',
    );

    // A query string is not part of the path.
    document
      .querySelector(
        '#browser-file [data-file-tree-row-id="viking://resources/sample-reader_wiki/index.md"]',
      )
      .click();
    await waitFor(() => link('browser-file', 'Query string'));
    const readsBeforeQuery = evidence().reads.length;
    link('browser-file', 'Query string').click();
    await waitFor(() => evidence().reads.length > readsBeforeQuery);
    const queryReads = evidence().reads.slice(readsBeforeQuery);
    assert.equal(
      queryReads.some((uri) => uri.includes('?')),
      false,
      'the query string must not reach the read endpoint',
    );

    // The bare origin stays exact: the tree matches the root by that literal value.
    document
      .querySelector(
        '#browser-file [data-file-tree-row-id="viking://resources/sample-reader_wiki/index.md"]',
      )
      .click();
    await waitFor(() => link('browser-file', 'Root resource'));
    const readsBeforeOrigin = evidence().reads.length;
    link('browser-file', 'Root resource').click();
    await waitFor(() => evidence().reads.length > readsBeforeOrigin);
    assert.equal(
      evidence().reads.slice(readsBeforeOrigin).includes('viking://'),
      true,
      'the root resource keeps its exact value',
    );

    // A relative link's escapes describe the author's own text, so they decode fully:
    // `%23` reaches the directory stored as `Finance#Q4`, `%25` the one stored as `100%`.
    // The absolute form keeps those escapes because there they decide resource identity.
    //
    // 相对链接的转义描述作者自己的文本，因此完全解码：`%23` 打开存储名为 `Finance#Q4`
    // 的目录，`%25` 打开存储名为 `100%` 的目录。绝对形式保留这些转义，因为那里它们
    // 决定资源身份。
    for (const [name, target] of [
      ['Relative hash dir', 'viking://resources/Finance#Q4/guide.md'],
      ['Relative percent dir', 'viking://resources/100%/guide.md'],
    ]) {
      document
        .querySelector(
          '#browser-file [data-file-tree-row-id="viking://resources/sample-reader_wiki/index.md"]',
        )
        .click();
      await waitFor(() => link('browser-file', name));
      const readsBefore = evidence().reads.length;
      link('browser-file', name).click();
      await waitFor(() => evidence().reads.slice(readsBefore).includes(target));
    }

    for (const [index, name] of ['Finance#Q4', '100%', '100%20'].entries()) {
      const section = `literal-file-${index}`;
      await waitFor(() => link(section, 'Literal base child'));
      const readsBefore = evidence().reads.length;
      link(section, 'Literal base child').click();
      const target = `viking://resources/${name}/guide.md`;
      await waitFor(() => evidence().reads.slice(readsBefore).includes(target));
    }
  }));
