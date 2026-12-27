import { getI18n as getSharedUiI18n } from '@openviking/react/i18n'

export function syncSharedUiLanguage(language: string) {
  return getSharedUiI18n().changeLanguage(
    language.startsWith('zh') ? 'zh' : 'en',
  )
}
