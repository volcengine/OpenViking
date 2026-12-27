// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import {
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { createHash } from 'node:crypto'
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'

import i18n from '#/i18n'

import { RequestsPage } from '#/features/admin/gateway/components/requests-page'
import type * as Api from '#/features/admin/gateway/lib/api'
import type {
  GatewayKey,
  LogRecord,
  Upstream,
} from '#/features/admin/gateway/lib/api'
import { gatewayDocsUrl } from '#/features/admin/gateway/lib/client-guides'
import { parseRequestsSearch } from '#/features/admin/gateway/lib/search'

const api = vi.hoisted(() => ({
  listLogs: vi.fn(),
  listUpstreams: vi.fn(),
  listKeys: vi.fn(),
  resyncCapture: vi.fn(),
}))
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))

vi.mock('#/features/connection/hooks/use-studio-service', () => ({
  useStudioService: () => ({ ready: true, provider: 'opensource' }),
}))

vi.mock('#/features/connection/hooks/use-app-connection', () => ({
  useAppConnection: () => ({
    connection: {
      baseUrl: 'http://localhost:1933',
      accountId: 'acme',
      userId: 'admin',
      apiKey: '',
      adminApiKey: 'admin-key',
    },
    connectionRole: 'admin',
    isConnectionRoleLoading: false,
    serverMode: 'api_key',
  }),
}))
vi.mock('#/features/admin/gateway/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof Api>()),
  ...api,
}))
vi.mock('sonner', () => ({ toast }))

const NOW = Math.floor(Date.now() / 1000)
const SESSION = 'a'.repeat(64)

const UPSTREAMS = [{ id: 'u1', name: 'OpenAI production' }] as Upstream[]
const KEYS = [
  { id: 'k1', name: 'Laptop', prefix: 'ovgw_Ab3dE9x' },
] as GatewayKey[]

const RECORDS: LogRecord[] = [
  {
    time: NOW - 30,
    request_id: 'req-user',
    kind: 'user',
    model: 'gpt-5',
    status: 200,
    upstream_id: 'u1',
    session: SESSION,
    protocol: 'chat',
    credential_id: 'k1',
    input_tokens: 12000,
    cached_tokens: 9000,
    output_tokens: 300,
    recall_count: 3,
    recall_ms: 420,
    recall_reason: 'recalled',
    replay_hits: 2,
    capture_status: 'active',
  },
  {
    time: NOW - 60,
    request_id: 'req-tool',
    kind: 'continuation',
    model: 'gpt-5-mini',
    status: 200,
    upstream_id: 'u1',
    session: SESSION,
    protocol: 'chat',
    credential_id: 'k1',
    capture_status: 'active',
  },
  {
    time: NOW - 90,
    request_id: 'req-switch',
    kind: 'user',
    model: 'deepseek-chat',
    status: 200,
    upstream_id: 'removed-upstream',
    degradation: 'upstream_changed',
    session: SESSION,
    protocol: 'chat',
    credential_id: 'k1',
    capture_status: 'active',
  },
  {
    time: NOW - 100,
    request_id: 'req-unsaved',
    kind: 'user',
    model: 'unsaved-model',
    status: 200,
    session: SESSION,
    protocol: 'chat',
    credential_id: 'k1',
    capture_status: 'failed',
    capture_reason: 'openviking_http_503',
  },
  {
    // Written by an earlier gateway version.
    time: NOW - 120,
    kind: 'capture',
    session: 'b'.repeat(64),
    protocol: 'anthropic',
    credential_id: 'revoked-key',
    capture_status: 'paused',
    capture_reason: 'openviking_http_401',
  },
  {
    time: NOW - 150,
    request_id: 'req-error',
    kind: 'passthrough',
    model: 'claude-sonnet',
    status: 502,
  },
]

function renderPage(path = '/admin/gateway/requests') {
  const root = createRootRoute({ component: Outlet })
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: '/admin/gateway/requests',
        validateSearch: parseRequestsSearch,
        component: RequestsPage,
      }),
      createRoute({
        getParentRoute: () => root,
        path: '/admin/gateway/connect',
      }),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  })
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
  return router
}

/** The table row that shows `text`. */
function rowOf(text: string) {
  const row = screen.getByText(text).closest('tr')
  if (!row) throw new Error(`No row for ${text}`)
  return row
}

/** Hrefs of every link with this text, in page order. */
function hrefsOf(text: string) {
  return screen
    .getAllByText(text)
    .map((node) => node.closest('a')?.getAttribute('href'))
}

function expand(text: string) {
  fireEvent.click(
    within(rowOf(text)).getByRole('button', { name: 'Show details' }),
  )
}

beforeAll(async () => {
  await i18n.changeLanguage('en')
  // jsdom applies no CSS, so queries would also find the copies that tables
  // show only below `md`; leave those out and test the desktop layout.
  configure({ defaultIgnore: 'script, style, .md\\:hidden, .md\\:hidden *' })
})

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  api.listLogs.mockReset().mockResolvedValue(RECORDS)
  api.listUpstreams.mockReset().mockResolvedValue(UPSTREAMS)
  api.listKeys.mockReset().mockResolvedValue(KEYS)
  api.resyncCapture.mockReset().mockResolvedValue({ status: 'ok' })
  toast.success.mockReset()
  toast.error.mockReset()
})
afterEach(cleanup)

describe('RequestsPage', () => {
  it('shows the failover badge and where the request failed over from', async () => {
    api.listLogs.mockResolvedValue([
      {
        ...RECORDS[0],
        failover: [
          { upstream_id: 'u1', status: 429, reason: 'upstream_error' },
          {
            upstream_id: 'removed',
            status: null,
            reason: 'upstream_unreachable',
          },
        ],
      },
    ])
    renderPage()
    await screen.findByText('gpt-5')
    expect(within(rowOf('gpt-5')).getByText('Failed over')).toBeTruthy()
    expand('gpt-5')
    expect(await screen.findByText('Failover from')).toBeTruthy()
    expect(screen.getByText('From OpenAI production (429)')).toBeTruthy()
    expect(
      screen.getByText('From Deleted upstream (Connection failed)'),
    ).toBeTruthy()
  })

  it('leaves the failover UI out when the request did not fail over', async () => {
    renderPage()
    await screen.findByText('gpt-5')
    expect(screen.queryByText('Failed over')).toBeNull()
    expand('gpt-5')
    expect(screen.queryByText('Failover from')).toBeNull()
  })

  it('loads the latest 1,000 records and summarizes each request', async () => {
    renderPage()
    expect(await screen.findByText('gpt-5')).toBeTruthy()
    expect(api.listLogs.mock.calls[0][1]).toBe(1000)

    const row = rowOf('gpt-5')
    expect(within(row).getByText('New message')).toBeTruthy()
    expect(within(row).getByText('12K in · 75% cached · 300 out')).toBeTruthy()
    expect(within(row).getByText('+3')).toBeTruthy()
    expect(
      within(row).getByText('3 memory entries added in 420 ms'),
    ).toBeTruthy()
    expect(
      within(row).getByText(
        'Memory added to 2 earlier messages stayed in the history',
      ),
    ).toBeTruthy()
    expect(
      within(rowOf('deepseek-chat')).getByText('Upstream switched'),
    ).toBeTruthy()
    expect(within(rowOf('claude-sonnet')).getByText('502')).toBeTruthy()

    const issues = screen.getByRole('button', { name: /Issues/ })
    expect(within(issues).getByText('3')).toBeTruthy()
    expect(
      screen.getByText('Filters and search cover the latest 1,000 records.'),
    ).toBeTruthy()
    expect(hrefsOf('Docs')).toEqual([gatewayDocsUrl('requests', 'en')])
  })

  it('shows a dash for requests that report no token usage', async () => {
    api.listLogs.mockResolvedValue([
      {
        time: NOW - 30,
        request_id: 'req-count',
        kind: 'count',
        model: 'claude-count',
        status: 200,
        input_tokens: 0,
        output_tokens: 0,
      },
    ])
    renderPage()
    await screen.findByText('claude-count')
    const row = rowOf('claude-count')
    expect(within(row).queryByText('0 in · 0 out')).toBeNull()
    // Tokens, memory and saving are all empty.
    expect(within(row).getAllByText('—')).toHaveLength(3)
  })

  it('opens the issues view from the URL and switches views', async () => {
    const router = renderPage('/admin/gateway/requests?filter=issues')
    expect(await screen.findByText('deepseek-chat')).toBeTruthy()
    expect(screen.getByText('claude-sonnet')).toBeTruthy()
    expect(within(rowOf('unsaved-model')).getByText('Failed')).toBeTruthy()
    // Statuses from earlier versions are no longer flagged.
    expect(screen.queryByText('Paused')).toBeNull()
    expect(screen.queryByText('gpt-5')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /New messages/ }))
    await waitFor(() => expect(screen.getByText('gpt-5')).toBeTruthy())
    expect(screen.getByText('deepseek-chat')).toBeTruthy()
    expect(screen.queryByText('gpt-5-mini')).toBeNull()
    expect(screen.queryByText('claude-sonnet')).toBeNull()
    expect(router.state.location.search).toEqual({ filter: 'messages' })

    fireEvent.click(screen.getByRole('button', { name: /Tool steps/ }))
    await waitFor(() => expect(screen.getByText('gpt-5-mini')).toBeTruthy())
    expect(screen.queryByText('gpt-5')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /^All/ }))
    await waitFor(() => expect(router.state.location.search).toEqual({}))
    expect(screen.getByText('claude-sonnet')).toBeTruthy()
  })

  it('filters by request type and leaves a conflicting view', async () => {
    const router = renderPage('/admin/gateway/requests?filter=messages')
    await screen.findByText('gpt-5')
    fireEvent.click(screen.getByRole('combobox', { name: 'Request type' }))
    const option = await screen.findByRole('option', { name: 'Memory sync' })
    // Base UI selects only the highlighted option; hovering highlights it.
    fireEvent.mouseMove(option)
    fireEvent.click(option)

    await waitFor(() => expect(router.state.location.search).toEqual({}))
    expect(screen.queryByText('gpt-5')).toBeNull()
    expect(within(rowOf('Paused')).getByText('Memory sync')).toBeTruthy()
  })

  it('searches by key name and offers to clear filters', async () => {
    renderPage()
    await screen.findByText('gpt-5')
    const search = screen.getByRole('searchbox', {
      name: 'Search model, conversation or key',
    })

    fireEvent.change(search, { target: { value: 'laptop' } })
    await waitFor(() => expect(screen.queryByText('claude-sonnet')).toBeNull())
    expect(screen.getByText('gpt-5')).toBeTruthy()
    expect(screen.getByText('deepseek-chat')).toBeTruthy()

    fireEvent.change(search, { target: { value: 'no-such-model' } })
    expect(await screen.findByText('No matching requests')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(await screen.findByText('claude-sonnet')).toBeTruthy()
  })

  it('finds a conversation by the id the client sent', async () => {
    const clientId = 'open-webui-chat-42'
    api.listLogs.mockResolvedValue([
      ...RECORDS,
      {
        time: NOW - 200,
        request_id: 'req-webui',
        kind: 'user',
        model: 'webui-model',
        session: createHash('sha256').update(clientId).digest('hex'),
      },
    ])
    renderPage()
    await screen.findByText('webui-model')
    fireEvent.change(
      screen.getByRole('searchbox', {
        name: 'Search model, conversation or key',
      }),
      { target: { value: clientId } },
    )
    await waitFor(() => {
      expect(screen.queryByText('gpt-5')).toBeNull()
      expect(screen.getByText('webui-model')).toBeTruthy()
    })
  })

  it('explains an issue and names the upstream and key in the details', async () => {
    renderPage()
    await screen.findByText('deepseek-chat')
    expand('deepseek-chat')
    expect(screen.getByText('Deleted upstream')).toBeTruthy()
    expect(screen.getByText('Laptop')).toBeTruthy()
    expect(screen.getByText(/is no longer usable/)).toBeTruthy()
    expect(screen.getByText(/Re-enable the original upstream/)).toBeTruthy()

    expand('claude-sonnet')
    expect(
      screen.getByText(
        'The upstream answered with HTTP 502, and the client received this error.',
      ),
    ).toBeTruthy()
    // Only the provider error links troubleshooting; the issue explains itself.
    expect(hrefsOf('Troubleshooting')).toEqual([
      gatewayDocsUrl('upstreamError', 'en'),
    ])
  })

  it('links the docs for failed recalls and tools that were not offered', async () => {
    api.listLogs.mockResolvedValue([
      {
        time: NOW - 30,
        request_id: 'req-failed',
        kind: 'user',
        model: 'failed-model',
        status: 200,
        recall_reason: 'openviking_unavailable',
        tool_skip_reason: 'tools_forced_choice',
      },
      {
        time: NOW - 60,
        request_id: 'req-budget',
        kind: 'user',
        model: 'budget-model',
        status: 200,
        recall_reason: 'budget',
      },
    ])
    renderPage()
    await screen.findByText('failed-model')
    // Running out of budget is not a failure.
    expect(
      within(rowOf('failed-model')).getByText('Recall failed'),
    ).toBeTruthy()
    expect(
      within(rowOf('budget-model')).queryByText('Recall failed'),
    ).toBeNull()

    expand('budget-model')
    expect(
      screen.getByText('Too little budget left to add memory'),
    ).toBeTruthy()
    expect(screen.queryByText('Troubleshooting')).toBeNull()

    expand('failed-model')
    expect(hrefsOf('Troubleshooting')).toEqual([
      gatewayDocsUrl('noMemory', 'en'),
    ])
    expect(
      screen.getByText('Not offered: The client required a specific tool'),
    ).toBeTruthy()
    expect(hrefsOf('Learn more')).toEqual([
      gatewayDocsUrl('toolsNotOffered', 'en'),
    ])
  })

  it('explains a turn that was not saved and what a saved turn wrote', async () => {
    api.listLogs.mockResolvedValue([
      {
        time: NOW - 30,
        request_id: 'req-unsaved',
        kind: 'user',
        model: 'unsaved-model',
        status: 200,
        capture_status: 'failed',
        capture_reason: 'save_timeout',
      },
      {
        time: NOW - 60,
        request_id: 'req-saved',
        kind: 'user',
        model: 'saved-model',
        status: 200,
        capture_status: 'active',
        capture_messages: 4,
        openviking_session: 'ov-session-0123456789abcdef',
      },
    ])
    renderPage()
    await screen.findByText('unsaved-model')

    expand('saved-model')
    expect(screen.getByText('4 messages written')).toBeTruthy()
    expect(screen.getByText('ov-session-01234…')).toBeTruthy()
    expect(
      screen.getByRole('button', { name: 'Copy OpenViking session ID' }),
    ).toBeTruthy()
    expect(screen.queryByText('Learn more')).toBeNull()

    expand('unsaved-model')
    expect(screen.getByText('Saving to OpenViking timed out')).toBeTruthy()
    expect(hrefsOf('Learn more')).toEqual([
      gatewayDocsUrl('savingStatus', 'en'),
    ])
  })

  it('shows how full the context window was and what replaced earlier history', async () => {
    api.listLogs.mockResolvedValue([
      {
        time: NOW - 30,
        request_id: 'req-compacted',
        kind: 'user',
        model: 'compacted-model',
        status: 200,
        context_tokens: 180000,
        context_window: 200000,
        compaction_applied: 'anchor-1',
        compaction_tokens: 2400,
        compaction_ms: 8500,
      },
      {
        time: NOW - 60,
        request_id: 'req-window',
        kind: 'continuation',
        model: 'window-model',
        status: 200,
        context_tokens: 150000,
        context_window: 200000,
        compaction_failed: 'summary_truncated',
        window: 2,
        window_reset: true,
        window_reminder: 'hard',
      },
    ])
    renderPage()
    await screen.findByText('compacted-model')
    expand('compacted-model')
    expect(
      screen.getByText('About 180,000 of 200,000 tokens (90%)'),
    ).toBeTruthy()
    expect(
      screen.getByText('Sent with the earlier history replaced'),
    ).toBeTruthy()
    expect(
      screen.getByText('Summary of about 2,400 tokens written in 8.5 sec'),
    ).toBeTruthy()

    expand('window-model')
    expect(
      screen.getByText(
        'Compaction failed (summary_truncated), so the full history was sent',
      ),
    ).toBeTruthy()
    expect(screen.getByText('Window 2, managed by the model')).toBeTruthy()
    expect(screen.getByText('The model started a new window')).toBeTruthy()
    expect(
      screen.getByText('Told the model to start a new window now'),
    ).toBeTruthy()
    expect(hrefsOf('Troubleshooting')).toEqual([
      gatewayDocsUrl('contextLimit', 'en'),
    ])
  })

  it('does not claim the full history was sent when the summary was kept', async () => {
    api.listLogs.mockResolvedValue([
      {
        time: NOW - 30,
        request_id: 'req-still-over',
        kind: 'user',
        model: 'still-over-model',
        status: 200,
        context_tokens: 190000,
        context_window: 200000,
        compaction_tokens: 2400,
        compaction_ms: 8500,
        compaction_failed: 'still_over_threshold',
      },
    ])
    renderPage()
    await screen.findByText('still-over-model')
    expand('still-over-model')
    expect(
      screen.getByText(
        'Summary kept, but usage is still at or above Compact at (still_over_threshold)',
      ),
    ).toBeTruthy()
    expect(screen.queryByText(/full history was sent/)).toBeNull()
    expect(hrefsOf('Troubleshooting')).toEqual([
      gatewayDocsUrl('contextLimit', 'en'),
    ])
  })

  it('resyncs a conversation after confirmation', async () => {
    renderPage()
    await screen.findByText('gpt-5')
    expand('gpt-5')
    expect(screen.getByText('OpenAI production')).toBeTruthy()

    fireEvent.click(
      screen.getByRole('button', { name: 'Resync conversation…' }),
    )
    expect(
      await screen.findByText(
        'Start a fresh OpenViking session for this conversation?',
      ),
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Resync' }))

    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(api.resyncCapture).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'admin-key' }),
      'k1',
      { session: SESSION, protocol: 'chat' },
    )
    expect(toast.success).toHaveBeenCalledWith(
      'The conversation will be saved again when its next turn ends.',
    )
  })

  it('does not offer a resync once the key is revoked', async () => {
    renderPage()
    await screen.findByText('Memory sync')
    expand('Memory sync')
    expect(screen.getByText('Revoked key')).toBeTruthy()
    expect(
      screen.getByRole('button', { name: 'Resync conversation…' }),
    ).toHaveProperty('disabled', true)
    expect(
      screen.getByText(
        "The gateway key this conversation used has been revoked, so it can't be resynced.",
      ),
    ).toBeTruthy()
    // Saving states from earlier versions still link the docs on them.
    expect(hrefsOf('Learn more')).toEqual([
      gatewayDocsUrl('savingStatus', 'en'),
    ])
  })

  it('pages through 25 records at a time', async () => {
    api.listLogs.mockResolvedValue(
      Array.from({ length: 30 }, (_, index) => ({
        time: NOW - index,
        request_id: `req-${index}`,
        kind: 'user',
        model: `model-${index}`,
        status: 200,
      })),
    )
    renderPage()
    expect(await screen.findByText('model-0')).toBeTruthy()
    expect(screen.getByText('model-24')).toBeTruthy()
    expect(screen.queryByText('model-25')).toBeNull()
    expect(screen.getByText('30 records · page 1 of 2')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '2' }))
    expect(await screen.findByText('model-29')).toBeTruthy()
    expect(screen.queryByText('model-0')).toBeNull()
  })

  it('points to client setup when nothing has been logged yet', async () => {
    api.listLogs.mockResolvedValue([])
    renderPage()
    expect(await screen.findByText('No requests yet')).toBeTruthy()
    const connect = screen.getByRole('button', { name: 'Connect a client' })
    expect(connect.closest('a')?.getAttribute('href')).toBe(
      '/admin/gateway/connect',
    )
  })
})

describe('request estimated costs', () => {
  it('keeps currencies separate and explains partial estimates and summary calls', async () => {
    api.listLogs.mockResolvedValue([
      {
        ...RECORDS[0],
        model: 'priced-model',
        estimated_cost: {
          totals: [
            { currency: 'USD', amount: 0.012345 },
            { currency: 'CNY', amount: 0.5 },
          ],
          partial: true,
          includes_summary: true,
        },
      },
    ])
    renderPage()
    await screen.findByText('priced-model')
    const row = within(rowOf('priced-model'))
    expect(row.getByText('Est. 0.0123 USD · 0.5 CNY')).toBeTruthy()
    expect(row.getByText(/Partial/)).toBeTruthy()
    expand('priced-model')
    expect(screen.getByText('Estimated cost')).toBeTruthy()
    expect(screen.getByText('Includes compression summary calls.')).toBeTruthy()
    expect(
      screen.getByText(
        'Some calls have no price or no usage; the estimate includes only the priced usage.',
      ),
    ).toBeTruthy()
  })

  it('shows a dash for unpriced requests and preserves old rows when pricing is absent', async () => {
    api.listLogs.mockResolvedValue([
      { ...RECORDS[0], model: 'unknown-cost', estimated_cost: null },
      { ...RECORDS[0], request_id: 'legacy', model: 'legacy-cost' },
      {
        ...RECORDS[0],
        request_id: 'zero',
        model: 'zero-cost',
        estimated_cost: {
          totals: [{ currency: 'USD', amount: 0 }],
          partial: false,
          includes_summary: false,
        },
      },
    ])
    renderPage()
    await screen.findByText('unknown-cost')
    expect(within(rowOf('unknown-cost')).getByText('Est. —')).toBeTruthy()
    expect(within(rowOf('legacy-cost')).queryByText(/Est\./)).toBeNull()
    expect(within(rowOf('zero-cost')).getByText('Est. 0 USD')).toBeTruthy()
    expand('unknown-cost')
    expect(
      screen.getByText(
        'No estimate: the price or usage is missing, or the call uses a subscription.',
      ),
    ).toBeTruthy()
  })
})

describe('request secret sealing', () => {
  /** A user request with sealing fields, named by its model. */
  function sealed(model: string, fields: Partial<LogRecord>): LogRecord {
    return {
      time: NOW - 30,
      request_id: `req-${model}`,
      kind: 'user',
      model,
      status: 200,
      ...fields,
    }
  }

  it('shows what was sealed on the row and in the details', async () => {
    api.listLogs.mockResolvedValue([
      sealed('sealed-model', {
        secrets_sealed: 3,
        secrets_enrolled: 1,
        secrets_unsealed: 2,
        seal_calls: 2,
        seal_cache_hits: 1,
        seal_ms: 12.5,
      }),
    ])
    renderPage()
    await screen.findByText('sealed-model')
    const badge = within(rowOf('sealed-model')).getByText('Sealed 3')
    expect(badge.closest('[title]')?.getAttribute('title')).toBe(
      '3 texts sealed · 1 new value stored · 2 references unsealed',
    )
    expand('sealed-model')
    expect(screen.getByText('Secret sealing')).toBeTruthy()
    expect(
      screen.getByText(
        '3 texts sealed · 1 new value stored · 2 references unsealed',
      ),
    ).toBeTruthy()
    expect(
      screen.getByText('2 seal calls · 1 cache hit · 13 ms spent sealing'),
    ).toBeTruthy()
    expect(hrefsOf('Learn more')).toEqual([
      'https://docs.openviking.ai/en/gateway/14-seal-secrets#request-log',
    ])
    expect(screen.queryByText('Troubleshooting')).toBeNull()
  })

  it('says so when sealing was on but sealed nothing', async () => {
    api.listLogs.mockResolvedValue([
      sealed('quiet-model', {
        secrets_sealed: 0,
        seal_calls: 0,
        seal_cache_hits: 0,
        seal_ms: 0.42,
      }),
    ])
    renderPage()
    await screen.findByText('quiet-model')
    expect(within(rowOf('quiet-model')).queryByText(/Sealed/)).toBeNull()
    expand('quiet-model')
    expect(
      screen.getByText('On; nothing was sealed in this request'),
    ).toBeTruthy()
    expect(screen.getByText('0 ms spent sealing')).toBeTruthy()
  })

  it('labels requests that only stored or unsealed values', async () => {
    api.listLogs.mockResolvedValue([
      sealed('enrolled-model', { secrets_sealed: 0, secrets_enrolled: 1 }),
      sealed('unsealed-model', { secrets_sealed: 0, secrets_unsealed: 2 }),
    ])
    renderPage()
    await screen.findByText('enrolled-model')
    expect(within(rowOf('enrolled-model')).getByText('Stored 1')).toBeTruthy()
    const unsealed = within(rowOf('unsealed-model')).getByText('Unsealed 2')
    expect(unsealed.closest('[title]')?.getAttribute('title')).toBe(
      '2 references unsealed',
    )
    expand('enrolled-model')
    expect(screen.getByText('1 new value stored')).toBeTruthy()
    // No seal pass figures were recorded, so the technical line is left out.
    expect(screen.queryByText(/spent sealing/)).toBeNull()
  })

  it.each([
    ['secret_seal_failed', 503, 'Seal failed', /older than 0\.5\.7/],
    [
      'secret_seal_invalid_request',
      400,
      "Can't seal",
      /request itself cannot be sealed/,
    ],
    ['secret_unseal_failed', 502, 'Unseal failed', /client received HTTP 502/],
  ])(
    'explains %s without blaming the upstream',
    async (code, status, label, happened) => {
      api.listLogs.mockResolvedValue([
        sealed('failed-model', {
          status,
          error_reason: code,
          ...(code === 'secret_unseal_failed' ? { secrets_sealed: 1 } : {}),
        }),
      ])
      renderPage()
      await screen.findByText('failed-model')
      const badge = within(rowOf('failed-model')).getByText(label)
      expect(badge.closest('[title]')?.getAttribute('title')).toMatch(happened)
      expand('failed-model')
      // The row badge, the detail line and the callout title.
      expect(screen.getAllByText(label)).toHaveLength(3)
      expect(screen.getByText(happened)).toBeTruthy()
      expect(screen.getByText(/turn Seal secrets off/)).toBeTruthy()
      expect(screen.queryByText(/The upstream answered with HTTP/)).toBeNull()
      expect(screen.queryByText(/nothing was sealed/)).toBeNull()
      expect(hrefsOf('Troubleshooting')).toEqual([
        gatewayDocsUrl('sealFailure', 'en'),
      ])
      expect(gatewayDocsUrl('sealFailure', 'en')).toBe(
        'https://docs.openviking.ai/en/gateway/14-seal-secrets#when-sealing-cannot-be-done',
      )
    },
  )

  it('flags a streamed reply that could not be unsealed despite its 200', async () => {
    api.listLogs.mockResolvedValue([
      ...RECORDS,
      sealed('streamed-model', {
        secrets_sealed: 2,
        error_reason: 'secret_unseal_failed',
        stream_error: 'secret_unseal_failed',
      }),
    ])
    renderPage('/admin/gateway/requests?filter=issues')
    expect(await screen.findByText('streamed-model')).toBeTruthy()
    expect(screen.queryByText('gpt-5')).toBeNull()
    const issues = screen.getByRole('button', { name: /Issues/ })
    expect(within(issues).getByText('4')).toBeTruthy()

    const row = within(rowOf('streamed-model'))
    expect(row.getByText('200')).toBeTruthy()
    expect(row.getByText('Unseal failed')).toBeTruthy()
    expand('streamed-model')
    expect(screen.getByText(/The reply was already streaming/)).toBeTruthy()
    expect(screen.queryByText(/client received HTTP 502/)).toBeNull()
    expect(screen.getByText('2 texts sealed')).toBeTruthy()
    expect(hrefsOf('Troubleshooting')).toEqual([
      gatewayDocsUrl('sealFailure', 'en'),
    ])
  })

  it.each([
    ['secret_seal_failed', 'Seal failed', /would store more than 1,024/],
    ['secret_seal_invalid_request', "Can't seal", /such as a tool result/],
    ['secret_unseal_failed', 'Unseal failed', /could not be unsealed/],
  ])(
    'explains %s in a streamed tool loop by the sealing error alone',
    async (code, label, happened) => {
      // The gateway also records the tool loop it ended as degraded.
      api.listLogs.mockResolvedValue([
        sealed('loop-model', {
          secrets_sealed: 1,
          error_reason: code,
          stream_error: code,
          degradation: 'hidden_tool_loop_failed',
        }),
      ])
      renderPage()
      await screen.findByText('loop-model')
      const row = within(rowOf('loop-model'))
      expect(row.getByText('200')).toBeTruthy()
      expect(row.getByText(label)).toBeTruthy()
      expect(row.queryByText('OpenViking tools failed')).toBeNull()
      expand('loop-model')
      expect(screen.getByText(happened)).toBeTruthy()
      expect(screen.getByText(/The reply was already streaming/)).toBeTruthy()
      expect(screen.queryByText(/refused it with HTTP/)).toBeNull()
      expect(screen.queryByText(/A model call failed/)).toBeNull()
      expect(hrefsOf('Troubleshooting')).toEqual([
        gatewayDocsUrl('sealFailure', 'en'),
      ])
    },
  )

  it('keeps another degradation next to a sealing error', async () => {
    api.listLogs.mockResolvedValue([
      sealed('degraded-model', {
        status: 502,
        error_reason: 'secret_unseal_failed',
        degradation: 'capture_parse_failure',
      }),
    ])
    renderPage()
    await screen.findByText('degraded-model')
    const row = within(rowOf('degraded-model'))
    expect(row.getByText('Unseal failed')).toBeTruthy()
    expect(row.getByText('Reply not saved')).toBeTruthy()
    expand('degraded-model')
    // The sealing error comes first: it is why the request failed.
    expect(
      screen
        .getAllByText('What happened')
        .map((term) => term.nextElementSibling?.textContent),
    ).toEqual([
      expect.stringMatching(/client received HTTP 502/),
      expect.any(String),
    ])
  })

  it('leaves records without sealing fields and other errors as before', async () => {
    api.listLogs.mockResolvedValue([
      RECORDS[0],
      sealed('upstream-error', {
        status: 500,
        error_reason: 'upstream_error',
      }),
    ])
    renderPage()
    await screen.findByText('gpt-5')
    expect(screen.queryByText(/Sealed|Seal failed|Unseal failed/)).toBeNull()
    expand('gpt-5')
    expand('upstream-error')
    expect(screen.queryByText('Secret sealing')).toBeNull()
    expect(
      screen.getByText(
        'The upstream answered with HTTP 500, and the client received this error.',
      ),
    ).toBeTruthy()
    expect(hrefsOf('Troubleshooting')).toEqual([
      gatewayDocsUrl('upstreamError', 'en'),
    ])
  })
})
