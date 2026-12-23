import { getRenderErrors, getBuiltInLabels } from './built-in-labels.js';
import { useI18nRevision } from '../../shared/locale-context.js';

export function resolveConsoleLocale() {
  return getBuiltInLabels();
}

export function consoleLabels() {
  return resolveConsoleLocale().labels;
}

/** Render-failure copy is independent of request errors. */
export function useRenderErrors() {
  useI18nRevision();
  return getRenderErrors();
}
