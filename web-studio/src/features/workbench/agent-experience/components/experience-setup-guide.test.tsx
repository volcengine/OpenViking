// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import en from '#/i18n/locales/en/workspace'
import zh from '#/i18n/locales/zh-CN/workspace'
import { ExperienceSetupGuide } from './experience-setup-guide'

const connection = vi.hoisted(() => ({ serverMode: 'dev' }))
vi.mock('#/features/connection/hooks/use-app-connection', () => ({
  useAppConnection: () => ({ serverMode: connection.serverMode }),
}))

afterEach(cleanup)
beforeEach(() => {
  connection.serverMode = 'dev'
})

async function renderGuide(language: 'en' | 'zh-CN') {
  const i18n = createInstance()
  await i18n.init({
    fallbackLng: false,
    interpolation: { escapeValue: false },
    lng: language,
    resources: { en, 'zh-CN': zh },
  })
  render(
    <I18nextProvider i18n={i18n}>
      <ExperienceSetupGuide />
    </I18nextProvider>,
  )
}

describe('ExperienceSetupGuide Agent Evolution setup', () => {
  it.each([
    [
      'en',
      'Expand steps',
      'Agent Evolution is controlled by server configuration',
    ],
    ['zh-CN', '展开步骤', 'Agent Evolution 由服务端配置控制'],
  ] as const)(
    'explains server configuration in dev mode (%s)',
    async (language, expand, notice) => {
      await renderGuide(language)
      fireEvent.click(screen.getByRole('button', { name: expand }))
      expect(screen.getByText(notice)).toBeTruthy()
      expect(screen.getByText(/server\.agent_evolution\.enabled/)).toBeTruthy()
    },
  )

  it('keeps the account administrator instructions in API-key mode', async () => {
    connection.serverMode = 'api_key'
    await renderGuide('en')
    fireEvent.click(screen.getByRole('button', { name: 'Expand steps' }))
    expect(screen.getByText('Enable Agent Evolution')).toBeTruthy()
    expect(screen.getByText(/Ask an account administrator/)).toBeTruthy()
    expect(screen.queryByText(/server\.agent_evolution\.enabled/)).toBeNull()
  })
})
