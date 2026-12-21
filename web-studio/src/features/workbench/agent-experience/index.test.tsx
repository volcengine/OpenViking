// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentExperienceList } from './index'

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))

vi.mock('#/shared/api/ov-client/index', async () => ({
  ...(await import('#/shared/api/ov-client/errors')),
  ovClient: { client: { get, post } },
}))
vi.mock('#/features/connection/hooks/use-app-connection', () => ({
  useAppConnection: () => ({ identityScopeKey: 'test-account' }),
}))
vi.mock('@tanstack/react-router', () => ({ useNavigate: vi.fn() }))
vi.mock('./components/experience-setup-guide', () => ({
  ExperienceSetupGuide: () => null,
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en' },
    t: (key: string) => key,
  }),
}))
vi.mock('@openviking/react/components/experience-dashboard', () => ({
  ExperienceDashboard: ({
    data,
    hasMore,
    page,
    onPageChange,
  }: {
    data: {
      experiences?: Array<{
        name: string
        injectionCount?: number
        recallCount?: number
      }>
    }
    hasMore?: boolean
    page: number
    onPageChange: (page: number) => void
  }) => (
    <>
      <ul>
        {data.experiences?.map((item) => (
          <li key={item.name}>
            {item.name}: {item.injectionCount ?? '—'} /{' '}
            {item.recallCount ?? '—'}
          </li>
        ))}
      </ul>
      {hasMore ? (
        <button type="button" onClick={() => onPageChange(page + 1)}>
          Next
        </button>
      ) : null}
    </>
  ),
}))

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  get.mockReset()
  post.mockReset()
})

it('requests usage only for the visible search results', async () => {
  const directoryUri = 'viking://user/default/memories/experiences'
  const memories = Array.from({ length: 21 }, (_, index) => ({
    uri: directoryUri + '/match-' + (index + 1) + '.md',
  }))
  post.mockResolvedValue({
    status: 200,
    headers: {},
    data: { status: 'ok', result: { memories } },
  })
  get.mockImplementation(async ({ url }: { url: string }) => ({
    status: 200,
    headers: {},
    data: {
      status: 'ok',
      has_more: false,
      result:
        url === '/api/v1/fs/ls'
          ? []
          : { available: true, inject_count: 1, recall_count: 1 },
    },
  }))
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={client}>
      <AgentExperienceList directoryUri={directoryUri} onOpenFile={vi.fn()} />
    </QueryClientProvider>,
  )
  fireEvent.change(screen.getByRole('searchbox'), {
    target: { value: 'match' },
  })
  await screen.findByText('match-20.md: 1 / 1')
  expect(screen.queryByText(/^match-21\.md:/)).toBeNull()
  expect(
    get.mock.calls.filter(([request]) => request.query.experience_uri),
  ).toHaveLength(20)

  fireEvent.click(screen.getByRole('button', { name: 'Next' }))
  await screen.findByText('match-21.md: 1 / 1')
  expect(post).toHaveBeenCalledTimes(1)
})

it('shows today’s UTC usage and distinguishes zero from unavailable counts', async () => {
  const directoryUri = 'viking://user/default/memories/experiences'
  const names = ['today.md', 'unused.md', 'unavailable.md']
  vi.setSystemTime(new Date('2026-12-20T23:30:00Z'))
  const today = '2026-12-20'
  get.mockImplementation(
    async ({ url, query }: { url: string; query: Record<string, string> }) => {
      if (url === '/api/v1/fs/ls') {
        return {
          status: 200,
          headers: {},
          data: {
            status: 'ok',
            has_more: false,
            result: names.map((name) => ({
              name,
              uri: directoryUri + '/' + name,
            })),
          },
        }
      }
      const uri = query.experience_uri
      const used = uri.endsWith('/today.md')
      return {
        status: 200,
        headers: {},
        data: {
          status: 'ok',
          result: {
            available: !uri.endsWith('/unavailable.md'),
            inject_count: used ? 2 : 0,
            recall_count: used ? 3 : 0,
          },
        },
      }
    },
  )
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={client}>
      <AgentExperienceList directoryUri={directoryUri} onOpenFile={vi.fn()} />
    </QueryClientProvider>,
  )

  await screen.findByText(/^today\.md:/)
  await screen.findByText('today.md: 2 / 3')
  await screen.findByText('unused.md: 0 / 0')
  await screen.findByText('unavailable.md: — / —')
  for (const name of names) {
    expect(get).toHaveBeenCalledWith({
      url: '/api/v1/agent-evolution/experiences/usage',
      signal: expect.any(AbortSignal),
      query: {
        experience_uri: directoryUri + '/' + name,
        start_date: today,
        end_date: today,
      },
    })
  }
})
