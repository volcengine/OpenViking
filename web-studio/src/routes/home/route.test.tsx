// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import type * as ReactI18next from 'react-i18next'
import type * as TanStackRouter from '@tanstack/react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { HomePage } from '#/features/workbench/home/page'
import { OvClientError } from '#/shared/api/ov-client/errors'

const state = vi.hoisted(() => ({
  role: 'user',
  summary: vi.fn(),
  tokens: vi.fn(),
  commits: vi.fn(),
}))
vi.mock('#/features/connection/hooks/use-app-connection', () => ({
  useAppConnection: () => ({
    connection: {
      baseUrl: 'http://localhost:1933',
      accountId: 'account-a',
      userId: 'alice',
      apiKey: '',
      adminApiKey: '',
    },
    connectionRole: state.role,
    isConnectionRoleLoading: false,
  }),
}))
vi.mock('#/features/workbench/home/lib/api', () => ({
  fetchConsoleDashboardSummary: state.summary,
  fetchConsoleTokenSeries: state.tokens,
  fetchConsoleContextCommits: state.commits,
}))
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof TanStackRouter>()),
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}))
beforeEach(() => {
  state.role = 'user'
  state.summary.mockReset().mockResolvedValue({
    context_counts: { total: 0 },
    today_tokens: { total: 0 },
    today_retrievals: { total: 0 },
  })
  state.tokens.mockReset().mockResolvedValue({ items: [] })
  state.commits.mockReset().mockResolvedValue({ items: [] })
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

async function renderHome() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const view = render(
    <QueryClientProvider client={client}>
      <HomePage />
    </QueryClientProvider>,
  )
  return () => {
    view.unmount()
    client.clear()
  }
}

function metricPanels() {
  return [
    'contextData.title',
    'todayTokens.title',
    'todayRetrievals.title',
  ].map((title) =>
    within(screen.getByRole('heading', { name: title }).closest('section')!),
  )
}

it('shows an access hint without requesting metrics for an unknown identity', async () => {
  state.role = 'unknown'
  const close = await renderHome()
  try {
    expect(screen.getByText('personalUsageAccessRequired')).toBeTruthy()
    expect(state.summary).not.toHaveBeenCalled()
  } finally {
    close()
  }
})

it('shows unavailable values when metrics are disabled', async () => {
  state.summary.mockResolvedValue({ enabled: false })
  const close = await renderHome()
  try {
    await waitFor(() => expect(screen.getAllByText('—')).toHaveLength(3))
  } finally {
    close()
  }
})

it('renders successful zero measurements after the response completes', async () => {
  const zero = {
    context_counts: { total: 0 },
    today_tokens: { total: 0 },
    today_retrievals: { total: 0 },
  }
  let complete!: (value: typeof zero) => void
  state.summary.mockImplementation(
    () =>
      new Promise<typeof zero>((resolve) => {
        complete = resolve
      }),
  )
  const close = await renderHome()
  try {
    await waitFor(() => expect(state.summary).toHaveBeenCalled())
    for (const panel of metricPanels())
      expect(panel.queryByText('0')).toBeNull()
    await act(async () => {
      complete(zero)
    })
    await screen.findByText('contextData.files')
    for (const panel of metricPanels()) {
      expect(panel.getByText('0', { selector: '.text-4xl span' })).toBeTruthy()
      expect(panel.queryByText('—')).toBeNull()
    }
  } finally {
    close()
  }
})

it('uses each series result when the summary is disabled', async () => {
  state.summary.mockResolvedValue({ enabled: false })
  const close = await renderHome()
  try {
    await waitFor(
      () => expect(screen.getByText('tokenTrend.empty')).toBeTruthy(),
      { timeout: 2000 },
    )
    expect(screen.getByText('contextCommits.empty')).toBeTruthy()
  } finally {
    close()
  }
})

it.each(['loading', 'error'])(
  'withholds metric detail values during %s',
  async (stateName) => {
    if (stateName === 'loading')
      state.summary.mockImplementation(() => new Promise(() => {}))
    else state.summary.mockRejectedValue(new Error('Request failed'))
    const close = await renderHome()
    try {
      await waitFor(() => expect(state.summary).toHaveBeenCalled())
      if (stateName === 'error') await screen.findAllByRole('alert')
      expect(screen.queryByText('contextData.files')).toBeNull()
      for (const panel of metricPanels())
        expect(panel.queryByText('0')).toBeNull()
    } finally {
      close()
    }
  },
)

it('retains the diagnostic from each failed dashboard query', async () => {
  state.summary.mockRejectedValue(
    new OvClientError({ code: 'UNAUTHENTICATED', message: 'Missing API key.' }),
  )
  state.tokens.mockRejectedValue(new Error('<token history unavailable>'))
  state.commits.mockRejectedValue(new Error('   '))
  const close = await renderHome()
  try {
    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(5))
    for (const panel of metricPanels()) {
      const detail = panel.getByText(/Missing API key\./)
      expect(detail.closest('details')?.open).toBe(false)
    }
    const tokenPanel = within(
      screen
        .getByRole('heading', { name: 'tokenTrend.title' })
        .closest('section')!,
    )
    expect(tokenPanel.getByText('<token history unavailable>')).toBeTruthy()
    const commitsPanel = within(
      screen
        .getByRole('heading', { name: 'contextCommits.title' })
        .closest('section')!,
    )
    expect(commitsPanel.getByRole('alert').textContent).toBe('requestFailed')
    expect(commitsPanel.getByRole('alert').querySelector('details')).toBeNull()
  } finally {
    close()
  }
})
