import assert from 'node:assert/strict';

export async function assertResourcePathLinks({
  document,
  link,
  waitFor,
  evidence,
}) {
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
}
