// @vitest-environment jsdom
import { I18nextProvider } from 'react-i18next'
import i18n from '#/i18n/core'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { it, vi, expect, afterEach } from 'vitest'
import { AgentExperienceList } from './index'

const { fetchExperiences } = vi.hoisted(() => ({ fetchExperiences: vi.fn() }))
vi.mock('./lib/api', () => ({ fetchExperiences }))
vi.mock('./components/experience-setup-guide', () => ({
  ExperienceSetupGuide: () => null,
}))
vi.mock('#/features/connection/hooks/use-app-connection', () => ({
  useAppConnection: () => ({ identityScopeKey: 'alice' }),
}))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('shows the first page again from a failed second page without losing the cached directory', async () => {
  const uri = 'viking://user/alice/memories/experiences'
  fetchExperiences
    .mockResolvedValueOnce({
      items: [{ name: 'alpha.md', uri: uri + '/alpha.md' }],
      page: 0,
      pageSize: 20,
      hasMore: true,
    })
    .mockRejectedValueOnce(new Error('fixture'))
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  })
  const onOpenFile = vi.fn()
  const view = render(
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={client}>
        <AgentExperienceList directoryUri={uri} onOpenFile={onOpenFile} />
      </QueryClientProvider>
    </I18nextProvider>,
  )
  const nextLabel = i18n.t('agentExperiencePage:detail.nextPage')
  const prevLabel = i18n.t('agentExperiencePage:detail.previousPage')
  fireEvent.click(await view.findByRole('button', { name: nextLabel }))
  await waitFor(() =>
    expect(fetchExperiences).toHaveBeenCalledWith(
      expect.objectContaining({ page: 1 }),
    ),
  )
  await view.findByRole('alert')
  const prevButton = view.getByRole('button', { name: prevLabel })
  expect((prevButton as HTMLButtonElement).disabled).toBe(false)
  fireEvent.click(prevButton)
  fireEvent.click(await view.findByText('alpha.md'))
  expect(onOpenFile).toHaveBeenCalledWith(uri + '/alpha.md')
  expect(fetchExperiences).toHaveBeenCalledTimes(2)
  client.clear()
})
