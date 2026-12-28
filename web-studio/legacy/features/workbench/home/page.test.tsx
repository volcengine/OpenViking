// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { HomePage } from './page'

vi.mock('#legacy/features/connection/hooks/use-app-connection', () => ({
  useAppConnection: () => ({
    connection: {
      baseUrl: 'http://service.test',
      accountId: 'workspace',
      userId: 'alice',
      apiKey: '',
    },
    connectionRole: 'user',
    isConnectionRoleLoading: false,
  }),
}))

vi.mock('#legacy/features/workbench/home/lib/api', () => ({
  fetchConsoleDashboardSummary: async () => {
    throw new Error('Usage is temporarily unavailable')
  },
  fetchConsoleTokenSeries: async () => {
    throw new Error('Token history is unavailable')
  },
  fetchConsoleContextCommits: async () => {
    throw new Error('Commit history is unavailable')
  },
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

it('keeps per-panel diagnostics on the default Studio dashboard', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const view = render(
    <QueryClientProvider client={client}>
      <HomePage />
    </QueryClientProvider>,
  )
  try {
    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(5))
    for (const [title, message] of [
      ['contextData.title', 'Usage is temporarily unavailable'],
      ['todayTokens.title', 'Usage is temporarily unavailable'],
      ['todayRetrievals.title', 'Usage is temporarily unavailable'],
      ['tokenTrend.title', 'Token history is unavailable'],
      ['contextCommits.title', 'Commit history is unavailable'],
    ]) {
      const panel = within(
        screen.getByRole('heading', { name: title }).closest('section')!,
      )
      expect(panel.getByText(message).closest('details')?.open).toBe(false)
    }
  } finally {
    view.unmount()
    client.clear()
    vi.unstubAllGlobals()
  }
})
