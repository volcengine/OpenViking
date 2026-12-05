import studioI18n from '#/i18n/core'
// @vitest-environment jsdom

import en from '#/i18n/locales/en/workspace'
import zh from '#/i18n/locales/zh-CN/workspace'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type * as TanStackRouter from '@tanstack/react-router'
import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import type { ComponentType } from 'react'
import { I18nextProvider } from 'react-i18next'
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'

import type { TaskSummary } from '@ov-server/api/v1/tasks'
import { commitSession } from '#/features/workbench/sessions/lib/api'
import type { TaskRecord } from '#/features/workbench/tasks/lib/task-record'
import { postResources } from '#/gen/ov-client'
import { Route } from '#/routes/tasks/route'
import { toast } from 'sonner'

const clientMocks = vi.hoisted(() => ({
  getTasks: vi.fn(),
  getTaskSummary: vi.fn(),
}))

const navigationMocks = vi.hoisted(() => ({ navigate: vi.fn() }))
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof TanStackRouter>()),
  useNavigate: () => navigationMocks.navigate,
}))

vi.mock('#/shared/api/ov-client/index', () => ({
  getOvResult: async (value: unknown) => value,
  getTasks: clientMocks.getTasks,
  ovClient: {
    instance: { post: vi.fn() },
    client: { get: clientMocks.getTaskSummary },
  },
}))

vi.mock('#/gen/ov-client', () => ({ postResources: vi.fn() }))
vi.mock('#/features/workbench/sessions/lib/api', () => ({
  commitSession: vi.fn(),
}))
vi.mock('sonner', () => ({
  toast: { info: vi.fn(), success: vi.fn(), error: vi.fn() },
}))
vi.mock('#/features/connection/hooks/use-app-connection', () => ({
  useAppConnection: () => ({ identityScopeKey: 'test/test' }),
}))
vi.mock('#/features/workbench/monitoring/components/queue-status-card', () => ({
  QueueStatusCard: () => null,
}))
vi.mock('#/features/workbench/tasks/components/task-detail-sheet', () => ({
  TaskDetailSheet: () => null,
}))

const TaskPage = Route.options.component as ComponentType & {
  preload?: () => Promise<void>
}
beforeAll(async () => {
  await TaskPage.preload?.()
})

let records: TaskRecord[]
const queryClients: QueryClient[] = []

function runningTasks(count: number): TaskRecord[] {
  return Array.from({ length: count }, (_, index) => ({
    task_id: `task-${index + 1}`,
    task_type: index < 8 ? 'session_commit' : 'add_resource',
    resource_id: `resource-${index + 1}`,
    status: 'running',
    created_at: 100 + index,
  }))
}

async function renderPage(lng = 'en') {
  const i18n = createInstance()
  await i18n.init({
    lng,
    resources: { en, 'zh-CN': zh },
    interpolation: { escapeValue: false },
  })
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  queryClients.push(queryClient)
  render(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <TaskPage />
      </I18nextProvider>
    </QueryClientProvider>,
  )
  return userEvent.setup()
}

function taskRows() {
  return screen.queryAllByRole('row', {
    name: /^(View details for task |查看任务 )/,
  })
}

function expectRunningRows(count: number) {
  expect(taskRows()).toHaveLength(count)
  for (const row of taskRows()) {
    expect(within(row).getByText('Running')).toBeDefined()
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  records = runningTasks(12)
  clientMocks.getTaskSummary.mockReset()
  clientMocks.getTaskSummary.mockResolvedValue({
    completed: 240,
    failed: 60,
    total: 300,
    success_rate: 80,
    window_seconds: 86400,
    since: 0,
    until: 86400,
  } satisfies TaskSummary)
  clientMocks.getTasks.mockReset()
  // Model the API contract: filtering precedes ordering and the result limit.
  clientMocks.getTasks.mockImplementation(({ query }) =>
    records
      .filter((task) => !query.status || task.status === query.status)
      .filter((task) => !query.task_type || task.task_type === query.task_type)
      .sort((left, right) => Number(right.created_at) - Number(left.created_at))
      .slice(0, query.limit),
  )
})

afterEach(() => {
  cleanup()
  for (const client of queryClients.splice(0)) client.clear()
})

describe('task status presentation', () => {
  it('keeps the full-window success rate when list status and grouping change', async () => {
    const user = await renderPage()
    await screen.findByText('80.0%')
    await screen.findByRole('row', { name: 'View details for task task-12' })

    await user.click(
      screen.getByRole('button', { name: 'Latest per Resource' }),
    )
    expect(screen.getByText('80.0%')).toBeDefined()

    await user.click(screen.getByRole('combobox', { name: 'Task status' }))
    await user.click(await screen.findByRole('option', { name: 'Pending' }))
    await screen.findByText('No matching tasks')
    expect(screen.getByText('80.0%')).toBeDefined()
    expect(clientMocks.getTaskSummary).toHaveBeenCalledExactlyOnceWith({
      url: '/api/v1/tasks/summary',
      query: {},
    })
  })

  it('scopes the summary by task type and refreshes it with the list', async () => {
    const user = await renderPage()
    await screen.findByText('80.0%')

    clientMocks.getTaskSummary.mockResolvedValue({
      completed: 1,
      failed: 1,
      total: 2,
      success_rate: 50,
      window_seconds: 86400,
      since: 0,
      until: 86400,
    } satisfies TaskSummary)
    await user.click(screen.getByRole('combobox', { name: 'Task type' }))
    await user.click(
      await screen.findByRole('option', { name: 'Resource processing' }),
    )
    await screen.findByText('50.0%')
    expect(clientMocks.getTaskSummary).toHaveBeenLastCalledWith({
      url: '/api/v1/tasks/summary',
      query: { task_type: 'add_resource' },
    })

    clientMocks.getTaskSummary.mockClear()
    clientMocks.getTasks.mockClear()
    await user.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(clientMocks.getTaskSummary).toHaveBeenCalledTimes(1)
    expect(clientMocks.getTasks).toHaveBeenCalledTimes(1)
  })

  it('renders placeholder states for empty and failed summaries', async () => {
    clientMocks.getTaskSummary.mockResolvedValue({
      completed: 0,
      failed: 0,
      total: 0,
      success_rate: null,
      window_seconds: 86400,
      since: 0,
      until: 86400,
    } satisfies TaskSummary)
    await renderPage()
    await screen.findByText('0 completed / 0 failed attempts')
    expect(screen.getByText('—')).toBeDefined()

    cleanup()
    clientMocks.getTaskSummary.mockRejectedValue(new Error('network error'))
    await renderPage()
    await screen.findByText('Could not load summary')
    expect(screen.getByText('—')).toBeDefined()
  })
  it('keeps all twelve running tasks running in both rows and the count', async () => {
    await renderPage()
    await screen.findByRole('row', { name: 'View details for task task-12' })

    expectRunningRows(12)
    expect(screen.getByText('12 / 0')).toBeDefined()
  })

  it('shows no pending tasks when all tasks are running, including after type filtering', async () => {
    const user = await renderPage()
    await screen.findByRole('row', { name: 'View details for task task-12' })

    await user.click(screen.getByRole('combobox', { name: 'Task status' }))
    await user.click(await screen.findByRole('option', { name: 'Pending' }))
    await screen.findByText('No matching tasks')
    expect(taskRows()).toHaveLength(0)
    expect(screen.getByText('0 / 0')).toBeDefined()

    await user.click(screen.getByRole('button', { name: 'Clear filters' }))
    await screen.findByRole('row', { name: 'View details for task task-12' })
    await user.click(screen.getByRole('combobox', { name: 'Task type' }))
    await user.click(
      await screen.findByRole('option', { name: 'Resource processing' }),
    )
    await screen.findByText('4 / 0')
    expectRunningRows(4)
  })

  it.each([
    ['en', 'Pending', 'Task status'],
    ['zh-CN', '等待中', '任务状态'],
  ])(
    'renders and filters actual pending tasks in %s',
    async (lng, pendingLabel, filterLabel) => {
      records.push(
        ...[1, 2].map((index) => ({
          task_id: `pending-${index}`,
          task_type: 'add_resource',
          resource_id: `pending-resource-${index}`,
          status: 'pending',
          created_at: 200 + index,
        })),
      )
      const user = await renderPage(lng)
      await screen.findByRole('row', { name: /pending-2/ })
      expect(screen.getByText('12 / 2')).toBeDefined()

      await user.click(screen.getByRole('combobox', { name: filterLabel }))
      await user.click(
        await screen.findByRole('option', { name: pendingLabel }),
      )
      await screen.findByText('0 / 2')
      expect(taskRows()).toHaveLength(2)
      for (const row of taskRows()) {
        expect(within(row).getByText(pendingLabel)).toBeDefined()
      }
    },
  )

  it('preserves task statuses when grouping and pagination change the visible rows', async () => {
    records = runningTasks(26)
    records[25].resource_id = records[0].resource_id
    const user = await renderPage()
    await screen.findByRole('row', { name: 'View details for task task-26' })
    expectRunningRows(20)
    expect(screen.getByText('25 / 0')).toBeDefined()

    await user.click(
      screen.getByRole('button', { name: 'Latest per Resource' }),
    )
    expect(screen.getByText('26 / 0')).toBeDefined()
    expectRunningRows(20)

    await user.click(screen.getByRole('button', { name: 'Go to next page' }))
    expectRunningRows(6)
    expect(screen.getByText('26 / 0')).toBeDefined()
  })
  it('keeps separate compile runs and opens their dedicated detail page', async () => {
    records = ['cmp_one', 'cmp_two'].map((task_id) => ({
      task_id,
      task_type: 'compile',
      resource_id: 'same-source',
      status: 'running',
      created_at: 200,
    }))
    const user = await renderPage()
    await user.click(
      await screen.findByRole('row', { name: 'View details for task cmp_one' }),
    )
    expect(
      screen.getByRole('row', { name: 'View details for task cmp_two' }),
    ).toBeDefined()
    expect(navigationMocks.navigate).toHaveBeenCalledWith({
      to: '/compile/tasks/$taskId',
      params: { taskId: 'cmp_one' },
    })
  })
})

describe('session commit re-trigger feedback', () => {
  beforeEach(() => {
    records = [
      {
        task_id: 'failed-commit',
        task_type: 'session_commit',
        resource_id: 'session-1',
        status: 'failed',
        created_at: 100,
      },
    ]
    vi.mocked(commitSession).mockReset()
  })

  it.each([
    [
      'en',
      'no_messages',
      'No new task created: this session has no pending messages',
    ],
    ['zh-CN', 'no_messages', '未创建新任务：该会话没有待提交消息'],
    [
      'en',
      'all_within_keep_window',
      'No new task created: this session commit was skipped',
    ],
    ['zh-CN', 'all_within_keep_window', '未创建新任务：本次会话提交已跳过'],
    ['en', undefined, 'No new task created: this session commit was skipped'],
  ])(
    'reports skipped commits without success in %s (%s)',
    async (lng, reason, message) => {
      vi.mocked(commitSession).mockResolvedValue({
        status: 'skipped',
        reason,
        task_id: null,
      } as Awaited<ReturnType<typeof commitSession>>)
      const user = await renderPage(lng)
      await user.click(
        await screen.findByTitle(
          lng === 'en' ? 'Re-trigger Task' : '重新发起任务',
        ),
      )
      await waitFor(() => expect(toast.info).toHaveBeenCalledWith(message))
      expect(commitSession).toHaveBeenCalledWith('session-1')
      expect(toast.info).toHaveBeenCalledTimes(1)
      expect(toast.success).not.toHaveBeenCalled()
      expect(toast.error).not.toHaveBeenCalled()
    },
  )

  it('reports success when a new task is accepted', async () => {
    vi.mocked(commitSession).mockResolvedValue({
      status: 'accepted',
      task_id: 'new-task',
    } as Awaited<ReturnType<typeof commitSession>>)
    const user = await renderPage()
    await user.click(await screen.findByTitle('Re-trigger Task'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    expect(toast.info).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('reports request errors without success', async () => {
    vi.mocked(commitSession).mockRejectedValue(new Error('Commit failed'))
    const user = await renderPage()
    await user.click(await screen.findByTitle('Re-trigger Task'))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        studioI18n.t('studio:errors.requestFailed'),
        { description: 'Commit failed' },
      ),
    )
    expect(toast.info).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })
})

it('groups processing and total time without inventing legacy timing', async () => {
  records = [
    {
      task_id: 'measured',
      status: 'completed',
      task_type: 'add_resource',
      created_at: 100,
      updated_at: 700,
      processing_seconds: 61,
    },
    {
      task_id: 'pending',
      status: 'pending',
      task_type: 'add_resource',
      created_at: 100,
      processing_seconds: 0,
    },
    {
      task_id: 'legacy',
      status: 'completed',
      task_type: 'add_resource',
      created_at: 100,
      updated_at: 700,
    },
  ]
  await renderPage()
  const measured = await screen.findByRole('row', {
    name: 'View details for task measured',
  })
  expect(within(measured).getByText('1m 1s')).toBeDefined()
  expect(within(measured).queryByText(/Waiting Time/)).toBeNull()
  expect(screen.getByRole('columnheader', { name: 'Duration' })).toBeDefined()
  expect(within(measured).getByText('1m 1s').closest('td')).toBe(
    within(measured).getByText('10m').closest('td'),
  )
  expect(within(measured).getByText('10m')).toBeDefined()
  expect(
    within(
      screen.getByRole('row', { name: 'View details for task pending' }),
    ).getByText('Not started'),
  ).toBeDefined()
  const legacy = screen.getByRole('row', {
    name: 'View details for task legacy',
  })
  expect(within(legacy).getByText('Not recorded')).toBeDefined()
})

it('retries a URL import using the resource API path field', async () => {
  records = [
    {
      task_id: 'failed-import',
      task_type: 'add_resource',
      resource_id: 'https://example.com/article',
      status: 'failed',
      created_at: 100,
    },
  ]
  vi.mocked(postResources).mockResolvedValue(
    {} as Awaited<ReturnType<typeof postResources>>,
  )
  const user = await renderPage()
  await user.click(await screen.findByTitle('Re-trigger Task'))
  await waitFor(() =>
    expect(postResources).toHaveBeenCalledWith({
      body: {
        path: 'https://example.com/article',
        reason: 'Re-queued task: failed-import',
      },
    }),
  )
})
