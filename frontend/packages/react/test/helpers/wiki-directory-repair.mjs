import { createRef, useState } from 'react';
import {
  click,
  fixture,
  h,
  mount,
  ok,
  rootUri,
  settle,
  target,
  tree,
} from './preview-native-dom.mjs';
import { documentBody, pending } from './wiki-conflict-editor-dom.mjs';

export const directory = `${target}/nested`;
export const file = `${directory}/approvals.md`;

export async function mountDirectory(
  fileAccess,
  openDashboard = true,
  browserProps,
) {
  let content = `${documentBody}\n<!-- CONFLICTS_CONTENT\n${JSON.stringify(pending)}\n-->`;
  const browserRef = createRef();
  const fetch = fixture(
    target,
    true,
    ({ body: search, path, uri }) => {
      if (path.endsWith('/fs/ls')) {
        if (uri === rootUri)
          return ok([
            { uri: target, isDir: true, tags: ['compile_target=true'] },
          ]);
        if (uri === target) return ok([{ uri: directory, isDir: true }]);
        if (uri === directory)
          return ok([{ uri: file, isDir: false, tags: ['has_conflict=true'] }]);
      }
      if (path.endsWith('/fs/stat') && uri === file)
        return ok({ isDir: false, access: fileAccess });
      if (path.endsWith('/search/find'))
        return ok({
          resources:
            search.target_uri === target || search.target_uri === directory
              ? [{ uri: file, level: 2 }]
              : [],
        });
      if (path.endsWith('/content/read') && uri === file) return ok(content);
    },
    [{ to: target }],
  );
  function Browser() {
    const [uri, setUri] = useState(target);
    return tree(fetch, uri, {
      acl: true,
      ...browserProps,
      ref: browserRef,
      defaultExpansion: target,
      onNavigate: ({ uri }) => setUri(uri),
    });
  }
  const view = await mount(h(Browser));
  if (openDashboard) {
    await click(
      view.container.querySelector('[role="tab"][data-key^="dashboard:"]'),
    );
    await settle();
  }
  const repair = () =>
    view.container.querySelector(
      'button[aria-label="Edit conflict: Approval policy differs"]',
    );
  const fileLink = () =>
    view.container.querySelector('.ov-wiki-dashboard__file-link');
  const directoryRepair = () =>
    view.container.querySelector('button[aria-label="Repair: approvals.md"]');
  return {
    view,
    fetch,
    repair,
    fileLink,
    browserRef,
    directoryRepair,
    setContent: (value) => {
      content = value;
    },
  };
}
