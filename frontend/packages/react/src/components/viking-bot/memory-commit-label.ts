import { i18next } from '../../i18n/instance.js';
import type { Locale } from '../../shared/locale.js';

/** Shared copy for the memory action beneath a VikingBot reply. */
export function getVikingBotMemoryCommitLabel(
  _locale: Locale,
  completed: boolean,
): string {
  return completed
    ? i18next.t('viking_bot_memory_extracted', '已抽取长期记忆')
    : i18next.t('viking_bot_extract_memory', '抽取长期记忆');
}
