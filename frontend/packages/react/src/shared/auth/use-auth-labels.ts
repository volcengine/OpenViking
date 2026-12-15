import { getBuiltInLabels } from './built-in-labels.js';
import { useI18nRevision } from '../locale-context.js';
import { mergeLabels } from '../locale.js';
import type { AuthLabels, AuthMessages } from './types.js';

export function useAuthLabels(labels?: Partial<AuthLabels>) {
  useI18nRevision();
  return mergeLabels<AuthMessages>(getBuiltInLabels(), labels);
}
