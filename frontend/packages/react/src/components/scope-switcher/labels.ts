import { getBuiltInLabels } from './built-in-labels.js';
import type { ScopeSwitcherLabels } from './types.js';
import { mergeLabels } from '../../shared/locale.js';

export function resolveScopeLabels(
  labels?: ScopeSwitcherLabels,
): Required<ScopeSwitcherLabels> {
  const defaults = mergeLabels(getBuiltInLabels(), labels);
  return {
    ...defaults,
    noMatch: labels?.noMatch ?? labels?.empty ?? defaults.noMatch,
  };
}
