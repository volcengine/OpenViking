// @vitest-environment jsdom
import { MemoryTemplatesPage } from '#/features/admin/extraction-rules/components/memory-templates-page'
import type * as MemoryTemplatesModule from '#/features/admin/extraction-rules/lib/memory-templates'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  fetch: vi.fn(),
  save: vi.fn(),
  reset: vi.fn(),
}))
vi.mock(
  '#/features/admin/extraction-rules/lib/memory-templates',
  async (importOriginal) => ({
    ...(await importOriginal<typeof MemoryTemplatesModule>()),
    fetchMemoryTemplates: api.fetch,
    updateMemoryTemplate: api.save,
    resetMemoryTemplate: api.reset,
  }),
)
vi.mock('#/features/connection/hooks/use-app-connection', () => ({
  useAppConnection: () => ({
    connection: {
      accountId: 'acme',
      adminApiKey: 'admin-key',
      baseUrl: 'http://localhost',
      userId: 'admin',
    },
    connectionRole: 'admin',
    isConnectionRoleLoading: false,
    serverMode: 'api_key',
  }),
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const schema = {
  memory_type: 'profile',
  description: 'Original rule',
  directory: 'viking://user/{{ user_space }}/memories',
  filename_template: 'profile.md',
  enabled: true,
  fields: [{ name: 'content', description: 'Profile body', merge_op: 'patch' }],
}

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

it('publishes edited instructions with the locked schema values intact', async () => {
  api.fetch.mockResolvedValue({
    account_id: 'acme',
    templates: [
      {
        memory_type: 'profile',
        status: 'system_default',
        updated_at: null,
        defaults: schema,
        effective: schema,
      },
    ],
  })
  api.save.mockResolvedValue({})
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={client}>
      <MemoryTemplatesPage />
    </QueryClientProvider>,
  )

  fireEvent.click(
    (
      await screen.findAllByRole('button', { name: /memoryTemplates.fileName/ })
    )[0],
  )
  fireEvent.click(screen.getByRole('button', { name: 'memoryTemplates.edit' }))
  fireEvent.change(
    screen.getByRole('textbox', { name: 'memoryTemplates.typeDescription' }),
    {
      target: { value: 'New extraction rule' },
    },
  )
  fireEvent.click(screen.getByRole('button', { name: 'memoryTemplates.save' }))

  await waitFor(() => {
    expect(api.save).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'acme', apiKey: 'admin-key' }),
      'profile',
      {
        ...schema,
        description: 'New extraction rule',
      },
    )
  })
})

it('shows the path pattern returned by the server', async () => {
  const eventSchema = {
    ...schema,
    memory_type: 'events',
    directory: 'viking://user/{{ user_space }}/memories/events',
    filename_template: '{{ year }}/{{ month }}/{{ day }}/{{ event_name }}.md',
  }
  api.fetch.mockResolvedValue({
    account_id: 'acme',
    templates: [
      {
        memory_type: 'events',
        status: 'system_default',
        updated_at: null,
        defaults: eventSchema,
        effective: eventSchema,
      },
    ],
  })
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={client}>
      <MemoryTemplatesPage />
    </QueryClientProvider>,
  )

  fireEvent.click(
    (
      await screen.findAllByRole('button', { name: /memoryTemplates.fileName/ })
    )[3],
  )
  expect(
    screen.getByText(
      'viking://user/{{ user_space }}/memories/events/{{ year }}/{{ month }}/{{ day }}/{{ event_name }}.md',
    ),
  ).toBeTruthy()
})

it('filters the overview by rule name and restores all editable templates when cleared', async () => {
  api.fetch.mockResolvedValue({ account_id: 'acme', templates: [] })
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={client}>
      <MemoryTemplatesPage />
    </QueryClientProvider>,
  )
  expect(
    await screen.findAllByRole('button', { name: /memoryTemplates.fileName/ }),
  ).toHaveLength(4)
  const search = screen.getByRole('searchbox')
  fireEvent.change(search, { target: { value: 'profile' } })
  expect(
    screen.getAllByRole('button', { name: /memoryTemplates.fileName/ }),
  ).toHaveLength(1)
  fireEvent.change(search, { target: { value: 'no-matching-rule' } })
  expect(screen.getByRole('status').textContent).toBe(
    'memoryTemplates.noResults',
  )
  expect(
    screen.queryByRole('button', { name: /memoryTemplates.fileName/ }),
  ).toBeNull()
  fireEvent.change(search, { target: { value: '' } })
  expect(
    screen.getAllByRole('button', { name: /memoryTemplates.fileName/ }),
  ).toHaveLength(4)
})

it('compares saved instructions with current defaults without changing them', async () => {
  api.fetch.mockResolvedValue({
    account_id: 'acme',
    templates: [
      {
        memory_type: 'profile',
        status: 'custom',
        updated_at: '2026-05-01T00:00:00Z',
        defaults: schema,
        effective: {
          ...schema,
          fields: [{ ...schema.fields[0], description: 'Account rule' }],
        },
      },
    ],
  })
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={client}>
      <MemoryTemplatesPage />
    </QueryClientProvider>,
  )

  fireEvent.click(
    (
      await screen.findAllByRole('button', { name: /memoryTemplates.fileName/ })
    )[0],
  )
  fireEvent.click(screen.getByText('memoryTemplates.differsFromDefault'))
  expect(screen.getByText('Account rule')).toBeTruthy()
  fireEvent.click(screen.getByText('memoryTemplates.compareDefault'))
  expect(screen.getByText('Profile body').closest('details')?.open).toBe(true)
  expect(screen.getByText('memoryTemplates.unknownOrigin')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'memoryTemplates.edit' }))
  expect(screen.queryByText('memoryTemplates.compareDefault')).toBeNull()
  fireEvent.click(
    screen.getByRole('button', { name: 'memoryTemplates.resetField' }),
  )
  fireEvent.click(
    screen.getByRole('button', { name: 'memoryTemplates.cancel' }),
  )
  expect(screen.getByText('Account rule')).toBeTruthy()
  expect(api.save).not.toHaveBeenCalled()
  expect(api.reset).not.toHaveBeenCalled()
})
