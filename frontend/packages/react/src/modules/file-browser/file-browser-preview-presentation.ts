import type { FilePreviewActions } from '../../components/file-preview/index.js';
import { previewActionContext } from './file-browser-preview-action-source.js';
import type { useFileBrowserPreviewActions } from './use-file-browser-preview-actions.js';
import type { ResolvedLabels } from './file-browser-labels.js';
import type {
  FileBrowserPreviewActions,
  FileBrowserPreviewSlots,
} from './types.js';

export function fileBrowserPreviewPresentation(
  controls: ReturnType<typeof useFileBrowserPreviewActions>,
  previewActions: FileBrowserPreviewActions | undefined,
  previewSlots: FileBrowserPreviewSlots | undefined,
  breadcrumbPending: boolean,
  text: ResolvedLabels,
) {
  const getContext = (context: FilePreviewActions) =>
    previewActionContext(
      context,
      controls.context,
      controls.actionItems,
      {
        ...previewActions,
        copyContent:
          controls.policy.copyContent && previewActions?.copyContent !== false,
      },
      text,
    );
  const actionItems = previewSlots?.actionItems;
  const commandSource = (context: FilePreviewActions) => {
    const extended = getContext(context);
    return typeof actionItems === 'function'
      ? actionItems(extended)
      : (actionItems ?? extended.defaultActions);
  };
  const customActions = previewSlots?.actions;
  const slots = {
    ...previewSlots,
    breadcrumbPending,
    actions:
      typeof customActions === 'function'
        ? (context: FilePreviewActions) => customActions(getContext(context))
        : customActions,
  };
  return { commandSource, slots };
}
