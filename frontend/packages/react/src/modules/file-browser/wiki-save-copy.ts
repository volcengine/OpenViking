import { i18next } from '../../i18n/instance.js';
import { localizedCopy } from '../../shared/localized-copy.js';

export const getWikiSaveCopy = localizedCopy(() => ({
  saving: {
    title: i18next.t('file_browser_wiki_save_saving_title', 'Wiki 改动处理中'),
    content: i18next.t(
      'file_browser_wiki_save_saving_content',
      '正在保存，请稍候。',
    ),
  },
  success: {
    content: i18next.t('file_browser_wiki_save_success_content', '保存成功'),
  },
}));
