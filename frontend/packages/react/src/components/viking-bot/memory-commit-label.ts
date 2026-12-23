import { i18next } from '../../i18n/instance.js';

/** Shared copy for the memory action beneath a VikingBot reply. */
export function getVikingBotMemoryCommitLabel(completed: boolean): string {
  return completed
    ? i18next.t('viking_bot_memory_extracted', '已抽取长期记忆')
    : i18next.t('viking_bot_extract_memory', '抽取长期记忆');
}
