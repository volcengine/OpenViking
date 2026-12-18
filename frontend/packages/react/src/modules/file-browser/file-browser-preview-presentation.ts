import { createContext, createElement, useContext } from 'react';
import type { FilePreviewActions } from '../../components/file-preview/index.js';
import { previewActionContext } from './file-browser-preview-action-source.js';
import type { useFileBrowserPreviewActions } from './use-file-browser-preview-actions.js';
import type { ResolvedLabels } from './file-browser-labels.js';
import type {
  FileBrowserPreviewActions,
  FileBrowserPreviewSlots,
} from './preview-types.js';

// Keep the action component mounted when permissions or draft metadata change.
type Binding = {
  component: NonNullable<FileBrowserPreviewSlots['actions']>;
  extend: (
    actions: FilePreviewActions,
  ) => import('./preview-types.js').FileBrowserPreviewActionContext;
};
export const PreviewActionsContext = createContext<Binding | undefined>(
  undefined,
);
function PreviewActions(actions: FilePreviewActions) {
  const binding = useContext(PreviewActionsContext);
  return binding
    ? createElement(binding.component, binding.extend(actions))
    : null;
}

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
      controls.policy.copyContent
        ? previewActions
        : {
            excludedActions: ['copyContent'],
          },
      text,
    );
  const actionItems = previewActions?.items;
  const commandSource = (context: FilePreviewActions) => {
    const extended = getContext(context);
    return typeof actionItems === 'function'
      ? actionItems(extended)
      : (actionItems ?? extended.defaultActions);
  };
  const customActions = previewSlots?.actions;
  const binding = customActions
    ? { component: customActions, extend: getContext }
    : undefined;
  const slots = {
    hiddenPathMenu: previewSlots?.hiddenPathMenu,
    extraActions: previewSlots?.extraActions,
    breadcrumbPending,
    actions: customActions ? PreviewActions : customActions,
  };
  const toolbar = {
    excludedActions: (['copyPath', 'viewSwitch', 'edit'] as const).filter(
      (action) =>
        previewActions?.excludedActions?.includes(action) ||
        (action === 'viewSwitch' && !controls.policy.viewSwitch),
    ),
  };
  return { commandSource, slots, binding, toolbar };
}
