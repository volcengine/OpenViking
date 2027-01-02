// @vitest-environment jsdom
import { I18nextProvider } from 'react-i18next'
import i18n from '#/i18n/core'
import { OpenVikingProvider } from '@openviking/react/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createRootRoute,
  createRoute,
  createRouter,
  createMemoryHistory,
  RouterProvider,
} from '@tanstack/react-router'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, it, expect, vi } from 'vitest'
import { ExperienceDetailRoute } from './$experienceUri'

const api = vi.hoisted(() => ({
  fetchExperienceUsage: vi.fn(),
  fetchTrajectories: vi.fn(),
  fetchOutcomeDistribution: vi.fn(),
  fetchSourceTrajectories: vi.fn(),
}))
vi.mock('./lib/api', () => api)
vi.mock('#/features/connection/hooks/use-app-connection', () => ({
  useAppConnection: () => ({ identityScopeKey: 'alice' }),
}))
vi.mock('#/features/workbench/resources/lib/api', () => ({
  fetchFsStat: async () => null,
}))
vi.mock('#/features/workbench/resources/components/lazy-file-preview', () => ({
  LazyFilePreview: () => null,
}))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('loads all-time Studio data through the real detail route and resumes a short page after retry', async () => {
  const file = 'viking://user/alice/memories/experiences/test report.md'
  const root = createRootRoute()
  const route = createRoute({
    getParentRoute: () => root,
    path: '/agent-experience/$experienceUri',
    component: ExperienceDetailRoute,
  })
  const router = createRouter({
    history: createMemoryHistory({
      initialEntries: ['/agent-experience/' + encodeURIComponent(file)],
    }),
    routeTree: root.addChildren([route]),
  })
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  })
  const row = (name: string) => ({
    name,
    uri: 'viking://user/alice/memories/trajectories/' + name + '.md',
  })
  api.fetchExperienceUsage.mockResolvedValue({
    available: true,
    recallCount: 4,
    injectCount: 3,
  })
  api.fetchOutcomeDistribution.mockResolvedValue({ distribution: [] })
  api.fetchTrajectories
    .mockResolvedValueOnce({
      items: [row('first')],
      total: 2,
      offset: 0,
      limit: 20,
      hasMore: true,
    })
    .mockRejectedValueOnce(new Error('fixture'))
    .mockResolvedValueOnce({
      items: [row('last')],
      total: 2,
      offset: 1,
      limit: 20,
      hasMore: false,
    })
  const view = render(
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={client}>
        <OpenVikingProvider>
          <RouterProvider router={router} />
        </OpenVikingProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await view.findByText('first')
  expect(api.fetchTrajectories).toHaveBeenCalledWith(
    expect.objectContaining({
      experienceUri: file,
      offset: 0,
      timeRange: { startDate: undefined, endDate: undefined },
      signal: expect.anything(),
    }),
  )
  expect(api.fetchExperienceUsage).toHaveBeenCalledWith(
    expect.objectContaining({
      experienceUri: file,
      timeRange: { startDate: undefined, endDate: undefined },
      signal: expect.anything(),
    }),
  )
  expect(api.fetchSourceTrajectories).not.toHaveBeenCalled()
  const loadMoreLabel = i18n.t('agentExperiencePage:detail.loadMore')
  const retryLabel = i18n.t('agentExperiencePage:detail.retry')
  fireEvent.click(view.getByRole('button', { name: loadMoreLabel }))
  await waitFor(() =>
    expect(view.getByRole('button', { name: retryLabel })).toBeTruthy(),
  )
  expect(view.getByText('first')).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: retryLabel }))
  await view.findByText('last')
  expect(
    api.fetchTrajectories.mock.calls.map(([request]) => request.offset),
  ).toEqual([0, 1, 1])
  client.clear()
})
