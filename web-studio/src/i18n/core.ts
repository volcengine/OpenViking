import i18n, { createInstance } from 'i18next'
import type { i18n as I18nInstance } from 'i18next'
import LanguageDetector from 'i18next-browser-languagedetector'

import {
  defaultLanguage,
  isSupportedLanguage,
  normalizeLanguage,
  resources,
  supportedLanguages,
} from './resources'
import type { SupportedLanguage } from './resources'
import { syncManifestLanguage } from './manifest'

export const LANGUAGE_STORAGE_KEY = 'i18nextLng'

function readStoredLanguage(): SupportedLanguage | null {
  if (typeof window === 'undefined') return null
  try {
    const stored = window.localStorage.getItem(LANGUAGE_STORAGE_KEY)
    if (!stored) return null
    const normalized = normalizeLanguage(stored)
    return isSupportedLanguage(normalized) ? normalized : null
  } catch {
    return null
  }
}

export function initStudioI18n(instance: I18nInstance = createInstance()) {
  instance.use(LanguageDetector).init({
    defaultNS: 'common',
    detection: {
      caches: [],
      convertDetectedLanguage: normalizeLanguage,
      lookupLocalStorage: LANGUAGE_STORAGE_KEY,
      order: ['querystring', 'localStorage', 'navigator'],
    },
    fallbackLng: defaultLanguage,
    interpolation: {
      escapeValue: false,
    },
    ns: Object.keys(resources[defaultLanguage]),
    resources,
    returnNull: false,
    supportedLngs: supportedLanguages,
  })
  return instance
}

initStudioI18n(i18n)

export function setUserLanguage(
  language: string,
  instance: Pick<I18nInstance, 'changeLanguage'> = i18n,
) {
  const normalized = normalizeLanguage(language)
  const nextLanguage: SupportedLanguage = isSupportedLanguage(normalized)
    ? normalized
    : defaultLanguage
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(LANGUAGE_STORAGE_KEY, nextLanguage)
    } catch {
      // Ignore storage failures in restricted environments.
    }
  }
  return instance.changeLanguage(nextLanguage)
}

export default i18n

function syncDocumentLanguage() {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = i18n.resolvedLanguage ?? defaultLanguage
    syncManifestLanguage(document.documentElement.lang)
  }
}

function handleBrowserLanguageChange() {
  if (readStoredLanguage()) return
  void i18n.changeLanguage()
}

i18n.on('languageChanged', syncDocumentLanguage)
syncDocumentLanguage()

if (typeof window !== 'undefined') {
  window.addEventListener('languagechange', handleBrowserLanguageChange)
}
