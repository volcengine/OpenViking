import { getBuiltInLabels } from './built-in-labels.js';
import type { FileTreeLabels } from './types.js';
import type { ResolvedLabels } from './file-tree-row-context.js';
import { mergeLabels } from '../../shared/locale.js';

export function resolveFileTreeLabels(labels?: FileTreeLabels): ResolvedLabels {
  const defaults = getBuiltInLabels();
  return {
    ...mergeLabels<ResolvedLabels>(defaults, labels),
    info: {
      description: mergeLabels(
        defaults.info.description,
        labels?.info?.description,
      ),
      triggerBehavior: mergeLabels(
        defaults.info.triggerBehavior,
        labels?.info?.triggerBehavior,
      ),
      field: mergeLabels(defaults.info.field, labels?.info?.field),
    },
  };
}
