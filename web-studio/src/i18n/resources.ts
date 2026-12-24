import en from './locales/en'
import zhCN from './locales/zh-CN'

export const defaultLanguage = 'en' as const

export const resources = {
  en,
  'zh-CN': zhCN,
} as const

export type SupportedLanguage = keyof typeof resources

export const supportedLanguages = Object.keys(resources) as SupportedLanguage[]

export function isSupportedLanguage(
  language: string,
): language is SupportedLanguage {
  return (supportedLanguages as readonly string[]).includes(language)
}

export function normalizeLanguage(language: string): string {
  const trimmed = language.trim()
  const primary = trimmed.toLowerCase().split(/[-_]/)[0]
  if (primary === 'zh') return 'zh-CN'
  if (primary === 'en') return 'en'
  return trimmed
}
