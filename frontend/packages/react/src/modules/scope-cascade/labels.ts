import { getRenderErrors, getBuiltInLabels } from './built-in-labels.js';
import { useI18nRevision } from '../../shared/locale-context.js';
import { type Locale } from '../../shared/locale.js';

export function resolveScopeCascadeLabels() {
  return getBuiltInLabels();
}

/** Private render-failure copy; independent of request errors and public label overrides. */
export function useRenderErrors() {
  useI18nRevision();
  return getRenderErrors();
}
