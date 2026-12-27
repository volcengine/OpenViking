import { getBuiltInLabels } from './built-in-labels.js';
import type { ScopeSelectorLabels } from './types.js';

export function resolveScopeLabels(): Required<ScopeSelectorLabels> {
  return getBuiltInLabels();
}
