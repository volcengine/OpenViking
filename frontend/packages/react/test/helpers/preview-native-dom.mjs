import {
  h,
  mount,
  recordingFetch,
  ok,
  click,
  act,
  settle,
  button,
} from './acl-dom.mjs';
import { FileBrowser } from '@openviking/react/modules/file-browser';
import { OpenVikingProvider } from '@openviking/react/client';
export { h, mount, recordingFetch, ok, click, act, settle, button };
export const rootUri = 'viking://resources';
export const target = `${rootUri}/wiki`;
export function fixture(uri, isDir, intercept, targets = []) {
  return recordingFetch((call) => {
    const result = intercept?.(call);
    if (result !== undefined) return result;
    if (call.path.endsWith('/compile/configs')) return ok({ targets });
    if (call.path.endsWith('/fs/attrs')) return ok({ attrs: { tags: [] } });
    if (call.path.endsWith('/fs/stat'))
      return ok({
        isDir:
          call.uri.replace(/\/+$/, '') === uri.replace(/\/+$/, '')
            ? isDir
            : true,
        access: 'manage',
      });
    if (call.path.endsWith('/fs/ls')) {
      const normalizedUri = uri.replace(/\/+$/, '');
      // A directory listing returns only direct children. A deep-linked
      // document below a compile target must not appear twice in the tree.
      const children = new Map();
      for (const path of [...targets.map(({ to }) => to), uri]) {
        const prefix = call.uri.replace(/\/$/, '') + '/';
        if (!path.startsWith(prefix)) continue;
        const name = path.slice(prefix.length).split('/')[0];
        if (!name) continue;
        const child = prefix + name;
        const target = targets.some(({ to }) => to === child);
        children.set(child, {
          uri: child,
          isDir: target || child !== normalizedUri || isDir,
          ...(target ? { tags: ['compile_target=true'] } : {}),
        });
      }
      return ok([...children.values()]);
    }
    if (/\/content\/(read|abstract|overview)$/.test(call.path)) return ok('');
    if (call.path.endsWith('/snapshot/log')) return ok([]);
    if (call.path.endsWith('/snapshot/versions')) return ok({ versions: [] });
    if (call.path.endsWith('/content/download'))
      return Promise.resolve(new Response('raw bytes'));
    return ok({});
  });
}
export function tree(fetch, uri, props = {}, identity = {}) {
  return h(
    OpenVikingProvider,
    { fetch, ...identity },
    h(FileBrowser, { rootUri, uri, ...props }),
  );
}
export async function openAction(label) {
  const trigger = document.querySelector('[aria-haspopup="menu"]');
  if (trigger) await click(trigger);
  const node = [
    ...document.querySelectorAll('[role="menuitem"], button[aria-label]'),
  ].find(
    (entry) =>
      entry.textContent.trim() === label ||
      entry.getAttribute('aria-label') === label,
  );
  await click(node);
}
export const workflow = () =>
  document.querySelector('.ov-file-browser-workflow[role="dialog"]');
