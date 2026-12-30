import { isSystemUri } from '../../shared/resource-uri.js';
import type { FileBrowserApi } from './file-browser-state-types.js';
import type { FileBrowserPreviewSlots } from './preview-types.js';

export function withSystemPreviewSlots(
  tabs: FileBrowserApi['previewTabs'],
  systemDirectoryBody: FileBrowserPreviewSlots['systemDirectoryBody'],
  systemEditing: NonNullable<
    import('./types.js').FileBrowserProps['editing']
  >['systemFile'],
) {
  return (systemDirectoryBody === null || systemDirectoryBody === undefined) &&
    !systemEditing
    ? tabs
    : tabs?.map((tab) => {
        if (
          systemDirectoryBody !== null &&
          systemDirectoryBody !== undefined &&
          tab.kind === 'directory' &&
          isSystemUri(tab.key)
        ) {
          return {
            ...tab,
            slots: { ...tab.slots, emptyFallback: systemDirectoryBody },
          };
        }
        if (
          tab.kind === 'file' &&
          !tab.loading &&
          systemEditing?.uri === tab.key &&
          isSystemUri(tab.key)
        ) {
          return { ...tab, editing: systemEditing.editing };
        }
        return tab;
      });
}
