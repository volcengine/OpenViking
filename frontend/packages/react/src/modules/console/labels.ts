import { getRenderErrors, getBuiltInLabels } from './built-in-labels.js';
import { useI18nRevision } from '../../shared/locale-context.js';
import { mergeLabels, type Locale } from '../../shared/locale.js';
import type { ConsoleLabels } from './types.js';

export function resolveConsoleLocale() {
  return getBuiltInLabels();
}

export function consoleLabels(_locale: Locale, overrides?: ConsoleLabels) {
  const defaults = resolveConsoleLocale().labels;
  const merged = mergeLabels(defaults, overrides);
  return {
    ...merged,
    commandConsole: overrides?.commandConsole,
    vikingBot: mergeLabels<NonNullable<ConsoleLabels['vikingBot']>>(
      { welcomeDescription: overrides?.description ?? defaults.description },
      overrides?.vikingBot,
    ),
  };
}

/** Private render-failure copy; independent of request errors and public label overrides. */
export function useRenderErrors() {
  useI18nRevision();
  return getRenderErrors();
}
