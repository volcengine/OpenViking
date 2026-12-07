import { initI18n } from '@openviking/react/i18n';
import { useLang } from '@rspress/core/runtime';
import { useEffect } from 'react';

export default function UiI18n() {
  const language = useLang() === 'zh' ? 'zh' : 'en';

  // 将文档路由语言同步到 i18next。路由切换后需重新同步；初始化使用本地词条，无需清理。
  useEffect(() => {
    void initI18n(language);
  }, [language]);

  return null;
}
