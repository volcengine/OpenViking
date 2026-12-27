import { compileTargetError, isCompileDataNamespaceRoot } from './uris.js';
import type { CompilePickerProps } from './picker-types.js';
import type { useConversationReferences } from '../use-conversation-references.js';
import type { ContextPickerProps } from '../../../components/context-picker/index.js';
import { isSystemUri } from '../../../shared/resource-uri.js';

export function pickerOperations(
  { references, expandDirectory }: ReturnType<typeof useConversationReferences>,
  onBrowseRoot?: (uri: string | undefined) => void,
): ContextPickerProps['operations'] {
  return {
    toggleExpand: async (row) => {
      if (isCompileDataNamespaceRoot(row.uri)) {
        onBrowseRoot?.(row.expanded ? undefined : row.uri);
      }
      await expandDirectory?.(row.uri);
    },
    loadMore: async (row) => {
      await references?.onLoadMore?.(row.parentId);
    },
    retry: async (row) => {
      await references?.onRetry?.(row.parentId);
    },
  };
}

export function pickerRows(
  references: ReturnType<typeof useConversationReferences>['references'],
  mode: CompilePickerProps['mode'],
) {
  const skill = mode === 'skill';
  return (references?.rows ?? [])
    .filter(
      (row) =>
        skill ||
        !isSystemUri(row.kind === 'entry' ? row.uri : (row.parentId ?? '')),
    )
    .filter(
      (row) =>
        row.kind !== 'entry' ||
        row.type === 'directory' ||
        (skill && row.name === 'SKILL.md'),
    )
    .map((row) =>
      row.kind === 'entry' &&
      ((skill && row.type === 'directory') ||
        (mode === 'target' && compileTargetError(row.uri)))
        ? { ...row, selectable: false }
        : row,
    );
}
