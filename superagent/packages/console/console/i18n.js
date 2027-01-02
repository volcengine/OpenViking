import { storage } from './storage.js';
import english from './en.js';
import { h } from './dom.js';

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

// Only localize presentation. The original level remains the API and model key.
const effortNames = new Map([
  ['none', '无'], ['off', '关闭'], ['minimal', '最低'], ['low', '低'], ['medium', '中'],
  ['high', '高'], ['xhigh', '超高'], ['max', '最高'], ['ultra', '极高'], ['persistent', '持续'],
]);
export function effortSuffix(level) {
  const name = language === 'zh' && typeof level === 'string' && effortNames.get(level.toLowerCase());
  return name ? ` · ${name}` : '';
}

export function effortLabel(level) {
  return typeof level === 'string' ? level + effortSuffix(level) : level;
}

// Preserve the text label for titles, native options and accessible names.
export function effortView(level, label = effortLabel(level)) {
  const suffix = effortSuffix(level);
  if (!suffix || !label.endsWith(suffix)) return label;
  return h('span', { class: 'effort-label' }, label.slice(0, -suffix.length),
    h('span', { class: 'effort-meaning' }, suffix));
}

export function t(source, ...values) {
  const message = language === 'en' ? english[source] ?? source : source;
  return values.length ? message.replace(/\{(\d+)\}/g, (_, i) => String(values[i])) : message;
}
