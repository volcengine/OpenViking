import { registerHooks } from 'node:module';
import { createElement, useEffect, useState } from 'react';
import { toFileViewerDiff } from '../../src/modules/file-browser/preview-history-patch.ts';

// Keep workflow tests focused on the query/selection/clipboard boundary. The real
// browser verifies FileViewer, whose browser-only imports cannot execute in Node.
registerHooks({
  resolve(specifier, context, next) {
    if (
      specifier.startsWith('@openviking/agentic-ui/file-viewer/') ||
      /\/preview-history-core(?:~[^/]+)?\.js$/.test(specifier)
    )
      return { url: import.meta.url, shortCircuit: true };
    return next(specifier, context);
  },
});
export const diff = () => ({});
export const markdown = () => ({});
export const code = () => ({});
export function FileViewerCore({ source }) {
  const [content, setContent] = useState('');
  useEffect(() => {
    let active = true;
    void source.file.text().then((value) => {
      if (active) setContent(value);
    });
    return () => {
      active = false;
    };
  }, [source]);
  return createElement(
    'pre',
    { 'data-testid': 'history-viewer-source' },
    content,
  );
}
export function PreviewHistoryCore({
  content,
  changes,
  view,
  path,
  addedFile,
  deletedFile,
}) {
  const patch =
    changes &&
    toFileViewerDiff(
      changes.map((line) => ({
        isNewFile: addedFile,
        isDeletedFile: deletedFile,
        kind: line.kind === 'same' ? 'context' : line.kind,
        content: line.text.replace(/\r?\n$/, ''),
        filePath: path ?? 'version.md',
        noNewlineAtEnd: !line.text.endsWith('\n'),
      })),
      view,
    );
  return createElement(
    'pre',
    { 'data-testid': 'history-viewer-source' },
    patch ?? content,
  );
}
