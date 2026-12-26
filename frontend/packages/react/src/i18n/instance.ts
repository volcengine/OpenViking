import { createInstance, type i18n } from 'i18next';
import en from '../locales/en.json';

export type LanguageType = 'zh' | 'en';

export const i18next: i18n = createInstance();

const namespace = 'openviking-ui';
const listeners = new Set<() => void>();
let revision = 0;
let resourceStore: typeof i18next.store | undefined;

function notifyI18nChange() {
  revision++;
  listeners.forEach((listener) => listener());
}

function onResourceChange(_language: string, changedNamespace: string) {
  if (changedNamespace === namespace) {
    notifyI18nChange();
  }
}

i18next.on('languageChanged', () => {
  // 再次初始化会替换资源仓库，监听也要切到新的实例。
  if (resourceStore !== i18next.store) {
    resourceStore?.off('added', onResourceChange);
    resourceStore?.off('removed', onResourceChange);
    resourceStore = i18next.store;
    resourceStore.on('added', onResourceChange);
    resourceStore.on('removed', onResourceChange);
  }
  notifyI18nChange();
});

export const getI18nRevision = () => revision;

export function subscribeI18n(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 设置组件库界面语言和可选的翻译覆盖。Set the UI language and optional translations. */
export function initI18n(
  language: LanguageType = 'zh',
  resource?: Record<string, unknown>,
): void {
  // All initial resources are bundled or supplied by the host. No backend is registered.
  void i18next.init({
    initAsync: false,
    lng: language,
    ns: [namespace],
    defaultNS: namespace,
    fallbackLng: false,
    interpolation: { escapeValue: false, prefix: '{', suffix: '}' },
    resources: {
      en: { [namespace]: { ...en, ...(language === 'en' ? resource : {}) } },
      zh: { [namespace]: language === 'zh' ? { ...resource } : {} },
    },
  });
}

// 宿主未设置语言时，独立组件默认使用中文。
initI18n();

/** 读取组件库使用的独立翻译实例。Read the library translation instance. */
export function getI18n(): i18n {
  return i18next;
}

export function getI18nLanguage(): LanguageType {
  return i18next.language?.split('-')[0] === 'en' ? 'en' : 'zh';
}

export function getI18nLocale() {
  return getI18nLanguage() === 'en' ? 'en-US' : 'zh-CN';
}
