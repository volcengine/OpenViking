import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  fetchTasks,
  TASK_PAGE_SIZE,
} from '#/features/workbench/tasks/lib/task-list'

const clientMocks = vi.hoisted(() => ({
  getTasks: vi.fn(),
}))

vi.mock('#/shared/api/ov-client/index', () => ({
  getOvResult: async (value: unknown) => value,
  getTasks: clientMocks.getTasks,
}))

vi.mock('#/i18n/core', () => ({
  default: { t: (key: string) => key },
}))

beforeEach(() => {
  vi.clearAllMocks()
})

describe('task list requests', () => {
  it('loads and orders the cursor page', async () => {
    clientMocks.getTasks.mockResolvedValue({
      items: [
        { created_at: 1, task_id: 'old-task' },
        { created_at: 2, task_id: 'new-task' },
      ],
      has_more: false,
    })

    await expect(fetchTasks('all', 'all')).resolves.toEqual([
      expect.objectContaining({ task_id: 'new-task' }),
      expect.objectContaining({ task_id: 'old-task' }),
    ])
    expect(clientMocks.getTasks).toHaveBeenCalledWith({
      query: { limit: TASK_PAGE_SIZE, pagination: 'cursor' },
      signal: undefined,
    })
    expect(TASK_PAGE_SIZE).toBe(200)
  })

  it('uses the generated client contract for task-type filters', async () => {
    clientMocks.getTasks.mockResolvedValue({ items: [], has_more: false })

    await fetchTasks('session_commit', 'all')

    expect(clientMocks.getTasks).toHaveBeenCalledWith({
      query: {
        limit: TASK_PAGE_SIZE,
        pagination: 'cursor',
        task_type: 'session_commit',
      },
      signal: undefined,
    })
  })

  it('finds matching tasks before the server applies its result limit', async () => {
    const failedTask = {
      task_id: 'old-failure',
      task_type: 'session_commit',
      status: 'failed',
      created_at: 1,
    }
    const records = [
      ...Array.from({ length: TASK_PAGE_SIZE }, (_, index) => ({
        task_id: `completed-${index}`,
        task_type: 'session_commit',
        status: 'completed',
        created_at: TASK_PAGE_SIZE + 1 - index,
      })),
      failedTask,
    ]
    clientMocks.getTasks.mockImplementation(({ query }) => ({
      items: records
        .filter((task) => !query.status || task.status === query.status)
        .filter(
          (task) => !query.task_type || task.task_type === query.task_type,
        )
        .slice(0, query.limit),
      has_more: false,
    }))

    await expect(fetchTasks('session_commit', 'failed')).resolves.toEqual([
      failedTask,
    ])
    expect(clientMocks.getTasks).toHaveBeenCalledWith({
      query: {
        limit: TASK_PAGE_SIZE,
        pagination: 'cursor',
        task_type: 'session_commit',
        status: 'failed',
      },
      signal: undefined,
    })
  })

  it('loads older running tasks beyond the first 200 records', async () => {
    const records = Array.from({ length: 479 }, (_, index) => ({
      task_id: `task-${index}`,
      task_type: 'session_commit',
      status: index === 478 ? 'running' : 'pending',
      created_at: 479 - index,
    }))
    clientMocks.getTasks.mockImplementation(({ query }) => {
      const offset = Number(query.cursor ?? 0)
      const nextOffset = offset + query.limit
      return {
        items: records.slice(offset, nextOffset),
        has_more: nextOffset < records.length,
        next_cursor: nextOffset < records.length ? String(nextOffset) : null,
      }
    })

    const result = await fetchTasks('session_commit', 'all')

    expect(result).toHaveLength(479)
    expect(result.at(-1)).toMatchObject({
      task_id: 'task-478',
      status: 'running',
    })
    expect(clientMocks.getTasks).toHaveBeenCalledTimes(3)
    expect(clientMocks.getTasks).toHaveBeenLastCalledWith({
      query: {
        pagination: 'cursor',
        cursor: '400',
        limit: TASK_PAGE_SIZE,
        task_type: 'session_commit',
      },
      signal: undefined,
    })
  })

  it('preserves filters and cancellation across cursor pages', async () => {
    const signal = new AbortController().signal
    clientMocks.getTasks
      .mockResolvedValueOnce({
        items: [{ task_id: 'first' }],
        has_more: true,
        next_cursor: 'older',
      })
      .mockResolvedValueOnce({
        items: [{ task_id: 'second' }],
        has_more: false,
      })

    await expect(
      fetchTasks('session_commit', 'failed', signal),
    ).resolves.toHaveLength(2)
    expect(clientMocks.getTasks).toHaveBeenLastCalledWith({
      query: {
        pagination: 'cursor',
        cursor: 'older',
        limit: TASK_PAGE_SIZE,
        task_type: 'session_commit',
        status: 'failed',
      },
      signal,
    })
  })

  it('reports a later-page failure instead of displaying a partial total', async () => {
    clientMocks.getTasks
      .mockResolvedValueOnce({
        items: [{ task_id: 'first' }],
        has_more: true,
        next_cursor: 'older',
      })
      .mockRejectedValueOnce(new Error('second page failed'))

    await expect(fetchTasks('all', 'all')).rejects.toThrow('second page failed')
  })

  it('rejects a repeating cursor rather than looping forever', async () => {
    clientMocks.getTasks.mockResolvedValue({
      items: [],
      has_more: true,
      next_cursor: 'same',
    })

    await expect(fetchTasks('all', 'all')).rejects.toThrow(
      'pagination.incomplete',
    )
    expect(clientMocks.getTasks).toHaveBeenCalledTimes(2)
  })

  it.each([[], { items: [] }])(
    'rejects an incomplete page rather than claiming a full task list',
    async (response) => {
      clientMocks.getTasks.mockResolvedValue(response)
      await expect(fetchTasks('all', 'all')).rejects.toThrow(
        'invalidTaskResponse',
      )
    },
  )

  it('propagates request failures to the query error state', async () => {
    clientMocks.getTasks.mockRejectedValue(new Error('request failed'))

    await expect(fetchTasks('all', 'all')).rejects.toThrow('request failed')
  })
})
