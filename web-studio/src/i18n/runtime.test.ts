// @vitest-environment jsdom
import {
  OvClientError,
  normalizeOvClientError,
} from '#/shared/api/ov-client/errors'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LANGUAGE_STORAGE_KEY, initStudioI18n, setUserLanguage } from './core'
import { formatDateTime, formatNumber } from './format'
import i18n from './index'

function mockBrowserLanguages(languages: readonly string[]) {
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(languages)
  vi.spyOn(navigator, 'language', 'get').mockReturnValue(languages[0] ?? '')
}

afterEach(async () => {
  vi.restoreAllMocks()
  localStorage.clear()
  await i18n.changeLanguage('en')
})

describe('Studio language at runtime', () => {
  it('synchronizes document language on every switch', async () => {
    for (const language of ['zh-CN', 'en']) {
      await i18n.changeLanguage(language)
      expect(document.documentElement.lang).toBe(language)
    }
  })

  it('formats dates and numbers with the UI language instead of the browser default', async () => {
    const date = new Date('2026-10-19T08:30:00Z')
    const options = { month: 'short', day: 'numeric', timeZone: 'UTC' } as const
    for (const language of ['zh-CN', 'en']) {
      await i18n.changeLanguage(language)
      expect(formatDateTime(date, options)).toBe(
        new Intl.DateTimeFormat(language, options).format(date),
      )
      expect(formatNumber(12345)).toBe(
        new Intl.NumberFormat(language).format(12345),
      )
    }
  })

  it('localizes API-key guidance and keeps server diagnostics intact', async () => {
    await i18n.changeLanguage('zh-CN')
    const error = new OvClientError({
      code: 'UNAUTHENTICATED',
      message: 'Missing API key',
      details: { trace: 'raw' },
    })
    expect(error.message).toBe('Missing API key 请前往设置配置 X-API-Key。')
    expect(error.details).toEqual({ trace: 'raw' })
    expect(normalizeOvClientError(error)).toBe(error)
    await i18n.changeLanguage('en')
    expect(
      new OvClientError({ code: 'UNAUTHENTICATED', message: 'Missing API key' })
        .message,
    ).toBe('Missing API key Please go to Settings and set X-API-Key.')
  })

  it.each([
    [['zh'], 'zh-CN'],
    [['zh-CN'], 'zh-CN'],
    [['zh-Hans'], 'zh-CN'],
    [['zh-Hans-CN', 'en'], 'zh-CN'],
    [['zh-SG'], 'zh-CN'],
    [['zh-TW'], 'zh-CN'],
    [['ja-JP', 'zh-Hans'], 'zh-CN'],
    [['en-US'], 'en'],
    [['en-GB', 'zh-CN'], 'en'],
    [['ja-JP', 'fr-FR'], 'en'],
  ] as const)(
    'detects browser languages %j as %s without caching to localStorage',
    (browserLanguages, expected) => {
      document.documentElement.lang = expected === 'zh-CN' ? 'en' : 'zh-CN'
      mockBrowserLanguages(browserLanguages)

      const detected = initStudioI18n()

      expect(detected.resolvedLanguage).toBe(expected)
      expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBeNull()
    },
  )

  it('continues following browser language changes until the user explicitly chooses a language', async () => {
    mockBrowserLanguages(['zh-Hans-CN'])
    window.dispatchEvent(new Event('languagechange'))
    await vi.waitFor(() => {
      expect(i18n.resolvedLanguage).toBe('zh-CN')
    })
    expect(document.documentElement.lang).toBe('zh-CN')
    expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBeNull()

    mockBrowserLanguages(['en-GB'])
    window.dispatchEvent(new Event('languagechange'))
    await vi.waitFor(() => {
      expect(i18n.resolvedLanguage).toBe('en')
    })
    expect(document.documentElement.lang).toBe('en')
    expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBeNull()

    await setUserLanguage('zh-CN')
    expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('zh-CN')
    expect(i18n.resolvedLanguage).toBe('zh-CN')

    mockBrowserLanguages(['en-US'])
    window.dispatchEvent(new Event('languagechange'))
    expect(i18n.resolvedLanguage).toBe('zh-CN')

    const reloaded = initStudioI18n()
    expect(reloaded.resolvedLanguage).toBe('zh-CN')
  })

  it('normalizes previously saved Chinese and English codes from localStorage', () => {
    mockBrowserLanguages(['en-US'])
    localStorage.setItem(LANGUAGE_STORAGE_KEY, 'zh-Hans')
    expect(initStudioI18n().resolvedLanguage).toBe('zh-CN')

    mockBrowserLanguages(['zh-CN'])
    localStorage.setItem(LANGUAGE_STORAGE_KEY, 'en-US')
    expect(initStudioI18n().resolvedLanguage).toBe('en')
  })
})
