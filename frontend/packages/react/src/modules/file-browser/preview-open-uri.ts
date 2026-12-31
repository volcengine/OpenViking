import { dashboardKey } from './dashboard-model.js';
import type { FileBrowserApi } from './file-browser-state-types.js';
import type { FileBrowserOpenResourceOptions } from './resource-navigation-types.js';

export async function openPreviewUri(
  browser: FileBrowserApi,
  target: string,
  options?: FileBrowserOpenResourceOptions,
): Promise<boolean> {
  const { allowed, current } = confirmResource(browser, target, options);
  if ((allowed !== true && !(await allowed)) || !current()) return false;
  // Forward the options: a cross-document fragment travels there, and dropping it
  // opens the file without locating the anchor.
  //
  // 透传 options：跨文档片段在它里面，丢掉就只打开文件、不定位锚点。
  return browser.actions.openResource(target, options);
}

/** Switching body and dashboard at one URI also leaves the current editor. */
export function confirmResource(
  browser: FileBrowserApi,
  uri: string,
  options?: FileBrowserOpenResourceOptions,
) {
  const showingDashboard =
    browser.currentUri !== null &&
    browser.previewKey === dashboardKey(browser.currentUri);
  const changesView = showingDashboard !== (options?.view === 'dashboard');
  return browser.confirmNavigation(uri, changesView ? 'dashboard' : undefined);
}
