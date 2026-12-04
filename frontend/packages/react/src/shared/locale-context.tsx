import { createContext, useContext, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import {
  getI18nLocale,
  getI18nRevision,
  subscribeI18n,
} from '../i18n/instance.js';
import type { Locale } from './locale.js';

const LocaleContext = createContext<Locale | undefined>(undefined);

export function useI18nRevision() {
  return useSyncExternalStore(subscribeI18n, getI18nRevision, getI18nRevision);
}

/** Local settings only affect formatting and layout. */
export function useLocale(locale?: Locale): Locale {
  const inherited = useContext(LocaleContext);
  useI18nRevision();
  return locale ?? inherited ?? getI18nLocale();
}

export function LocaleProvider({
  locale,
  children,
}: {
  locale?: Locale;
  children?: ReactNode;
}) {
  const inherited = useContext(LocaleContext);
  const value = locale ?? inherited;
  return (
    <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>
  );
}
