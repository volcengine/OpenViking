import { useSyncExternalStore } from 'react';
import {
  getI18nLocale,
  getI18nRevision,
  subscribeI18n,
} from '../i18n/instance.js';
import type { Locale } from './locale.js';

export function useI18nRevision() {
  return useSyncExternalStore(subscribeI18n, getI18nRevision, getI18nRevision);
}

/** Formatting, layout and copy always follow the same application language. */
export function useLocale(): Locale {
  useI18nRevision();
  return getI18nLocale();
}
