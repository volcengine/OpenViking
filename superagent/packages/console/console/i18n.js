import english from './en.js';

const languageKey = 'superagent-console-language';
export function resolveLanguage(saved, browserLanguages) {
  if (saved === 'zh' || saved === 'en') return saved;
  for (const tag of browserLanguages) {
    const language = tag.toLowerCase().split('-')[0];
    if (language === 'zh' || language === 'en') return language;
  }
  return 'zh';
}

const saved = globalThis.localStorage?.getItem(languageKey);
export const language = resolveLanguage(saved, globalThis.navigator?.languages ?? []);

export function setLanguage(next) {
  if (next !== language && (next === 'zh' || next === 'en')) {
    localStorage.setItem(languageKey, next);
    location.reload();
  }
}

export function t(source, ...values) {
  const message = language === 'en' ? english[source] ?? source : source;
  return values.length ? message.replace(/\{(\d+)\}/g, (_, i) => String(values[i])) : message;
}
