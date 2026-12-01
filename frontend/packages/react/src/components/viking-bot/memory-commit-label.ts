import type { Locale, LocaleMessages } from '../../shared/locale.js';

const labels: LocaleMessages<{ extract: string; extracted: string }> = {
  'zh-CN': { extract: '抽取长期记忆', extracted: '已抽取长期记忆' },
  'en-US': {
    extract: 'Extract long-term memory',
    extracted: 'Long-term memory extracted',
  },
};

/** Shared copy for the memory action beneath a VikingBot reply. */
export function getVikingBotMemoryCommitLabel(
  locale: Locale,
  completed: boolean,
): string {
  const copy = labels[locale];
  return completed ? copy.extracted : copy.extract;
}
