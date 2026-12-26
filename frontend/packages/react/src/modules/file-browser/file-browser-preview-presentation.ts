import type { FilePreviewActions } from '../../components/file-preview/index.js';
import { previewActionContext } from './file-browser-preview-action-source.js';
import type { useFileBrowserPreviewActions } from './use-file-browser-preview-actions.js';
import type { ResolvedLabels } from './file-browser-labels.js';
import type {
  FileBrowserPreviewActions,
  FileBrowserPreviewSlots,
} from './preview-types.js';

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
      controls.policy.copyContent,
      text,
    );
  const actionItems = previewActions?.items;
  const commandSource = (context: FilePreviewActions) => {
    const extended = getContext(context);
    return typeof actionItems === 'function'
      ? actionItems(extended)
      : (actionItems ?? extended.defaultActions);
  };
  const slots = {
    hiddenPathMenu: previewSlots?.hiddenPathMenu,
    breadcrumbPending,
  };
  const toolbar = {
    excludedActions: controls.policy.viewSwitch
      ? []
      : (['viewSwitch'] as const),
  };
  return { commandSource, slots, toolbar };
}
