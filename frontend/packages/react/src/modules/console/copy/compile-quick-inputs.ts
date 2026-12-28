import { i18next } from '../../../i18n/instance.js';
import { localizedCopy } from '../../../shared/localized-copy.js';

export const getCompileQuickInputsCopy = localizedCopy(() => ({
  compileQuickInputs: {
    createWiki: {
      label: 'Wiki',
      description: i18next.t(
        'console_compile_quick_inputs_create_wiki_description',
        '支持指定数据源并编译为Wiki',
      ),
      prompt: i18next.t(
        'console_compile_quick_inputs_create_wiki_prompt',
        '我要整理一份Wiki。',
      ),
    },
    dailyReport: {
      label: i18next.t(
        'console_compile_quick_inputs_daily_report_label',
        '日报 / 周报',
      ),
      description: i18next.t(
        'console_compile_quick_inputs_daily_report_description',
        '支持指定数据源并编译为日报或周报',
      ),
      prompt: i18next.t(
        'console_compile_quick_inputs_daily_report_prompt',
        '我要整理一份周报/日报，并设置定时更新',
      ),
    },
  },
}));
