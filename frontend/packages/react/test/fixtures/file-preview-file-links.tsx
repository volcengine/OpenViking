import { createRoot } from 'react-dom/client';
import { OpenVikingProvider } from '@openviking/react/client';
import { FilePreview } from '@openviking/react/components/file-preview';
import { FileBrowser } from '@openviking/react/modules/file-browser';

const rootUri = 'viking://resources';
const wikiRoot = `${rootUri}/sample-reader_wiki`;
const wikiIndex = `${wikiRoot}/index.md`;
const wikiAnalysis = `${wikiRoot}/analysis/三打白骨精艺术赏析.md`;
const wikiEntity = `${wikiRoot}/entity/孙悟空.md`;
const wikiRootEntity = `${wikiRoot}/entity/sample-reader用户记忆根目录.md`;
const userRoot = 'viking://user/sample-reader';
const literalDirs = ['Finance#Q4', '100%', '100%20'].map(
  (name) => `${rootUri}/${name}`,
);

const evidence = {
  file: [] as string[],
  reads: [] as string[],
  scrolled: [] as string[],
};
Object.assign(window, { fileLinksEvidence: evidence });
const scrollIntoView = HTMLElement.prototype.scrollIntoView;
HTMLElement.prototype.scrollIntoView = function (options) {
  evidence.scrolled.push(this.id);
  scrollIntoView?.call(this, options);
};

const wikiIndexContent = [
  '[记忆根目录](entity/sample-reader用户记忆根目录.md)',
  '[赏析](analysis/三打白骨精艺术赏析.md)',
  `[Sources](${userRoot})`,
  '[Encoded slash](viking://resources/a%2Fb.md)',
  '[Double encoded slash](viking://resources/a%252Fb.md)',
  '[Encoded space](viking://resources/child%20folder/note.md)',
  '[Root relative](/root-level.md)',
  '[Query string](entity/sample-reader用户记忆根目录.md?view=full)',
  '[Root resource](viking://)',
  '[Cross document anchor](analysis/三打白骨精艺术赏析.md#install)',
  '[Delayed anchor](concept/delayed.md#late-anchor)',
  '[Query only](?view=full)',
  '[Dot path](viking://resources/sample-reader_wiki/../guide.md)',
  '[Encoded dot](%2e%2e/guide.md)',
  '[Root anchor](viking://resources#install)',
  // A relative link writes escapes for the author's own text, so %23 must reach the
  // directory whose stored name contains a literal `#`.
  //
  // 相对链接的转义描述作者自己的文本，因此 %23 必须能打开存储名含字面 `#` 的目录。
  '[Relative hash dir](../Finance%23Q4/guide.md)',
  '[Relative percent dir](../100%25/guide.md)',
  '[Web reference](https://example.com/reference)',
  '[Same document](#wiki-details)',
  '<h2 id="wiki-details">Wiki details</h2>',
  '[Unsafe](javascript:alert(1))',
].join('\n\n');
const wikiAnalysisContent = [
  '[孙悟空](../entity/孙悟空.md)',
  '',
  '<h2 id="install">Install</h2>',
].join('\n');
const wikiDelayed = `${wikiRoot}/concept/delayed.md`;
const delayedContent = [
  '# Delayed target',
  '',
  '<h2 id="late-anchor">Late anchor</h2>',
].join('\n');
const literalContent = '[Literal base child](guide.md)';

const ok = (result: unknown) =>
  Promise.resolve(new Response(JSON.stringify({ status: 'ok', result })));
const fetch: typeof globalThis.fetch = (input) => {
  const url = new URL(String(input), 'https://preview.test');
  const uri = url.searchParams.get('uri') ?? '';
  if (url.pathname.endsWith('/fs/stat'))
    return ok({ uri, isDir: !uri.endsWith('.md'), access: 'manage' });
  if (url.pathname.endsWith('/fs/ls'))
    return ok(
      uri === 'viking://'
        ? [
            { uri: rootUri, isDir: true },
            { uri: 'viking://user', isDir: true },
          ]
        : uri === 'viking://user'
          ? [{ uri: userRoot, isDir: true }]
          : uri === rootUri
            ? [
                { uri: wikiRoot, isDir: true },
                { uri: `${rootUri}/guide.md`, isDir: false },
                ...literalDirs.map((dir) => ({ uri: dir, isDir: true })),
              ]
            : uri === wikiRoot
              ? [
                  { uri: wikiIndex, isDir: false },
                  { uri: `${wikiRoot}/analysis`, isDir: true },
                  { uri: `${wikiRoot}/concept`, isDir: true },
                  { uri: `${wikiRoot}/entity`, isDir: true },
                ]
              : uri === `${wikiRoot}/analysis`
                ? [{ uri: wikiAnalysis, isDir: false }]
                : uri === `${wikiRoot}/concept`
                  ? [{ uri: wikiDelayed, isDir: false }]
                  : uri === `${wikiRoot}/entity`
                    ? [
                        { uri: wikiEntity, isDir: false },
                        { uri: wikiRootEntity, isDir: false },
                      ]
                    : literalDirs.includes(uri)
                      ? [
                          { uri: `${uri}/index.md`, isDir: false },
                          { uri: `${uri}/guide.md`, isDir: false },
                        ]
                      : [],
    );
  if (/\/content\/(abstract|overview|read)$/.test(url.pathname)) {
    evidence.reads.push(uri);
    // The delayed target answers late so the anchor can only be located after its body
    // renders, which is the real cross-document case.
    //
    // 延迟目标晚一点返回，锚点只能在正文渲染后定位，这才是真实的跨文档场景。
    if (uri === wikiDelayed)
      return new Promise((resolve) =>
        setTimeout(() => resolve(ok(delayedContent)), 300),
      );
    if (uri === wikiIndex) return ok(wikiIndexContent);
    if (uri === wikiAnalysis) return ok(wikiAnalysisContent);
    return ok(literalContent);
  }
  if (url.pathname.endsWith('/fs/attrs')) return ok({ attrs: { tags: [] } });
  if (url.pathname.endsWith('/snapshot/log')) return ok([]);
  return ok({});
};

createRoot(document.getElementById('root')!).render(
  <>
    <section id="standalone-file">
      <FilePreview
        tabs={[
          {
            kind: 'file',
            key: `${wikiRoot}/note.md`,
            source: {
              fileName: 'note.md',
              content:
                '[Absolute resource](viking://resources/guide.md)\n\n[Web reference](https://example.com/reference)',
            },
            operations: {
              openUri: async (uri) => {
                evidence.file.push(uri);
              },
            },
          },
        ]}
      />
    </section>
    <section id="browser-file">
      <OpenVikingProvider fetch={fetch}>
        <FileBrowser rootUri="viking://" defaultUri={wikiIndex} />
      </OpenVikingProvider>
    </section>
    {literalDirs.map((dir, index) => (
      <section key={dir} id={`literal-file-${index}`}>
        <OpenVikingProvider fetch={fetch}>
          <FileBrowser rootUri={rootUri} defaultUri={`${dir}/index.md`} />
        </OpenVikingProvider>
      </section>
    ))}
  </>,
);
