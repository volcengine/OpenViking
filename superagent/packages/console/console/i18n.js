import { storage } from './storage.js';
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

const saved = storage.getItem(languageKey);
export let language = resolveLanguage(saved, globalThis.navigator?.languages ?? []);

// Static view definitions keep their identity across a language change.
const refreshLabels = [];
export function localized(build) {
  const labels = build();
  refreshLabels.push(() => Object.assign(labels, build()));
  return labels;
}

export function setLanguage(next) {
  if (next === language || (next !== 'zh' && next !== 'en')) return;
  storage.setItem(languageKey, next);
  language = next;
  for (const refresh of refreshLabels) refresh();
}

export function t(source, ...values) {
  const message = language === 'en' ? english[source] ?? source : source;
  return values.length ? message.replace(/\{(\d+)\}/g, (_, i) => String(values[i])) : message;
}
