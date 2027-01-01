import type { ReactNode } from 'react';
import type {
  FilePreviewActionSource,
  FilePreviewHeaderSlots,
  FilePreviewTab,
} from '../../components/file-preview/index.js';
import { openPreviewLink } from './preview-links.js';
import type { FileBrowserOpenResourceOptions } from './resource-navigation-types.js';

export function decorateTabs(
  tabs: readonly FilePreviewTab[],
  footer: ReactNode,
  titleExtra: ReactNode,
  readOnly?: boolean,
  previewSlots?: FilePreviewHeaderSlots & { breadcrumbPending?: boolean },
  actions?: FilePreviewActionSource,
  onOpenUri?: (
    uri: string,
    options?: FileBrowserOpenResourceOptions,
  ) => Promise<boolean>,
  onSave?: () => void,
): readonly FilePreviewTab[] {
  return tabs.map((tab) => {
    if (tab.kind === 'content') return tab;
    const editableTab =
      tab.kind === 'file' && readOnly
        ? {
            ...tab,
            editing: undefined,
            levels: tab.levels?.map((level) => ({
              ...level,
              editing: undefined,
            })),
          }
        : tab;
    return {
      ...editableTab,
      ...(editableTab.kind === 'file' && editableTab.editing && onSave
        ? {
            editing: {
              ...editableTab.editing,
              onSave: (value: string) => {
                editableTab.editing?.onSave?.(value);
                onSave();
              },
            },
          }
        : {}),
      actions: actions ?? tab.actions,
      operations: {
        ...tab.operations,
        openUri:
          tab.operations?.openUri ??
          (onOpenUri
            ? (target) => openPreviewLink(editableTab, target, onOpenUri)
            : undefined),
      },
      breadcrumbPending:
        previewSlots?.breadcrumbPending || tab.breadcrumbPending,
      slots: {
        ...tab.slots,
        hiddenPathMenu:
          previewSlots?.hiddenPathMenu ?? tab.slots?.hiddenPathMenu,
        actions:
          previewSlots?.actions === undefined
            ? tab.slots?.actions
            : previewSlots.actions,
        footer: tab.slots?.footer ?? footer,
        titleExtra: (
          <>
            {tab.slots?.titleExtra}
            {titleExtra}
          </>
        ),
        extraActions: previewSlots?.extraActions ? (
          <>
            {tab.slots?.extraActions}
            {previewSlots?.extraActions}
          </>
        ) : (
          tab.slots?.extraActions
        ),
      },
    };
  });
}
