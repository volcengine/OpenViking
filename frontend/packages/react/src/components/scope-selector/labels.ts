import { getBuiltInLabels } from './built-in-labels.js';
import type { ScopeSelectorLabels } from './types.js';
import { mergeLabels } from '../../shared/locale.js';

export function resolveScopeLabels(
  labels?: ScopeSelectorLabels,
): Required<ScopeSelectorLabels> {
  const defaults = mergeLabels(getBuiltInLabels(), labels);
  return {
    ...defaults,
    noMatch: labels?.noMatch ?? labels?.empty ?? defaults.noMatch,
  };
}
