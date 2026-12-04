import { getBuiltInLabels } from './built-in-labels.js';
import type { FileBrowserActionBarLabels } from './types.js';
import { mergeLabels } from '../../shared/locale.js';

export function resolveFileBrowserActionBarLabels(
  labels?: FileBrowserActionBarLabels,
): Required<FileBrowserActionBarLabels> {
  return mergeLabels(getBuiltInLabels(), labels);
}
