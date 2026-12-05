import {
  getRenderErrors,
  getJsonPreviewLabels,
  getBuiltInLabels,
} from './built-in-labels.js';
import { useI18nRevision } from '../../shared/locale-context.js';
import type { FilePreviewLabels } from './types.js';
import { mergeLabels } from '../../shared/locale.js';

export const DEFAULT_LABELS: Required<FilePreviewLabels> = getBuiltInLabels();

export function resolveFilePreviewLabels(
  labels?: FilePreviewLabels,
): Required<FilePreviewLabels> {
  return mergeLabels<Required<FilePreviewLabels>>(getBuiltInLabels(), labels);
}

/** Private render-failure copy; independent of request errors and public label overrides. */
export function useRenderErrors() {
  useI18nRevision();
  return getRenderErrors();
}

export function resolveJsonPreviewLabels() {
  return getJsonPreviewLabels();
}
