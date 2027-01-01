import { getI18n, initI18n } from '@openviking/react/i18n';
import { useLang } from '@rspress/core/runtime';
import { useEffect } from 'react';

if (typeof window !== 'undefined') {
  const initialLang = /(?:^|\/)en(?:\/|$)/.test(window.location.pathname)
    ? 'en'
    : 'zh';
  initI18n(initialLang);
}

export default function UiI18n() {
  const language = useLang() === 'zh' ? 'zh' : 'en';

  // 将文档路由语言同步到 i18next，避免重复调用 initI18n 清空运行时词条。
  useEffect(() => {
    if (getI18n().language !== language) {
      void getI18n().changeLanguage(language);
    }
  }, [language]);

  return null;
}
