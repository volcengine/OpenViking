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
  // 终端空态由 CommandConsole 内置渲染并自带默认文案；这里只转发宿主显式覆盖的三条旧字段，
  // 避免 Console 复制一份默认值而挡住 CommandConsole 后续的文案更新。
  // CommandConsole renders the terminal empty state with its own defaults; forward only the
  // legacy fields the host overrides explicitly, so Console never shadows later
  // CommandConsole copy changes with a duplicate default.
  const legacy = {
    emptyTitle: overrides?.commandTitle,
    emptyDescription: overrides?.commandDescription,
    quickStart: overrides?.quickStart,
  };
  return {
    ...merged,
    commandConsole: mergeLabels<NonNullable<ConsoleLabels['commandConsole']>>(
      Object.fromEntries(
        Object.entries(legacy).filter(([, value]) => value != null),
      ),
      overrides?.commandConsole,
    ),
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
