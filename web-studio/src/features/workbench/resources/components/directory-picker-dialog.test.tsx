// @vitest-environment jsdom
import { DirectoryPickerDialog } from '#/features/workbench/resources/components/directory-picker-dialog'
import zh from '#/i18n/locales/zh-CN/resources'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import type * as ReactI18next from 'react-i18next'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const list = vi.hoisted(() => vi.fn())
vi.mock('#/shared/ui/scroll-area', () => ({
  ScrollArea: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}))
vi.mock('#/shared/api/ov-client/index', async () => {
  const { getOvResult, isOvClientError } =
    await import('#/shared/api/ov-client/errors')
  return { getFsLs: list, getOvResult, isOvClientError }
})
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({
    t: (key: string, values: Record<string, unknown> = {}) => {
      const template =
        key
          .split('.')
          .reduce((value: any, part) => value?.[part], zh.addResource) ?? key
      return String(template).replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
        String(values[name] ?? ''),
      )
    },
  }),
}))

const root = 'viking://user/alice/resources/'
const shared = 'viking://resources/'
const folders: Record<string, string[]> = {
  [root]: ['project/', 'notes/'],
  [`${root}project/`]: ['research/'],
  [`${root}project/research/`]: [],
  [shared]: ['team/'],
}
const clients: QueryClient[] = []
const response = (result: string[], hasMore?: boolean) => ({
  status: 200,
  headers: {},
  data: { status: 'ok', result, has_more: hasMore },
})

beforeEach(() => {
  list
    .mockReset()
    .mockImplementation(({ query }: { query: { uri: string } }) =>
      Promise.resolve(response(folders[query.uri] ?? [])),
    )
})
afterEach(() => {
  cleanup()
  clients.splice(0).forEach((client) => client.clear())
})

function mount() {
  const onSelect = vi.fn()
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  })
  clients.push(client)
  function Harness({ revision }: { revision: number }) {
    const [open, setOpen] = useState(false)
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Open picker {revision}
        </button>
        <DirectoryPickerDialog
          open={open}
          onOpenChange={setOpen}
          value={root}
          userResourceRoot={root}
          identityScopeKey="alice"
          onSelect={onSelect}
        />
      </>
    )
  }
  const element = (revision: number) => (
    <QueryClientProvider client={client}>
      <Harness revision={revision} />
    </QueryClientProvider>
  )
  const page = render(element(0))
  return {
    onSelect,
    rerender: () => page.rerender(element(1)),
  }
}

it('preserves single-selection browsing and confirms only the current directory', async () => {
  const user = userEvent.setup()
  const page = mount()
  await user.click(screen.getByRole('button', { name: 'Open picker 0' }))
  await user.click(await screen.findByRole('button', { name: 'project' }))
  await screen.findByRole('button', { name: 'research' })
  page.rerender()
  expect(screen.getByRole('button', { name: 'research' })).toBeTruthy()
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(page.onSelect).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: '选择' }))
  expect(page.onSelect).toHaveBeenCalledExactlyOnceWith(`${root}project/`)
})

it('appends a later page and resets the offset inside a selected folder', async () => {
  const user = userEvent.setup()
  list
    .mockResolvedValueOnce(response(['archive/', 'notes/'], true))
    .mockResolvedValueOnce(response(['project/', 'readme.md'], true))
  const page = mount()
  await user.click(screen.getByRole('button', { name: 'Open picker 0' }))
  const more = zh.addResource.dirPicker.loadMore
  await user.click(await screen.findByRole('button', { name: more }))
  const project = await screen.findByRole('button', { name: 'project' })
  expect(list.mock.calls[1][0].query).toMatchObject({
    uri: root,
    offset: 2,
    sort_by: 'name',
    include_abstract: false,
  })
  expect(screen.getByRole('button', { name: 'notes' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: more })).toBeNull()
  await user.click(project)
  await screen.findByRole('button', { name: 'research' })
  expect(list.mock.calls[2][0].query.offset).toBe(0)
  await user.click(screen.getByRole('button', { name: '选择' }))
  expect(page.onSelect).toHaveBeenCalledExactlyOnceWith(`${root}project/`)
})

it('keeps the previous page selectable when loading more fails', async () => {
  const user = userEvent.setup()
  list
    .mockResolvedValueOnce(response(['project/'], true))
    .mockRejectedValueOnce(new Error('offline'))
  mount()
  await user.click(screen.getByRole('button', { name: 'Open picker 0' }))
  const more = zh.addResource.dirPicker.loadMore
  await user.click(await screen.findByRole('button', { name: more }))
  await screen.findByRole('alert')
  await user.click(screen.getByRole('button', { name: 'project' }))
  await screen.findByRole('button', { name: 'research' })
})

it('does not offer another page when only files remain', async () => {
  list.mockResolvedValueOnce(response(['readme.md'], true))
  mount()
  await userEvent
    .setup()
    .click(screen.getByRole('button', { name: 'Open picker 0' }))
  await screen.findByText(zh.addResource.dirPicker.empty)
  expect(
    screen.queryByRole('button', { name: zh.addResource.dirPicker.loadMore }),
  ).toBeNull()
})

it('discards navigation when cancelled and reopens at the original directory', async () => {
  const user = userEvent.setup()
  const page = mount()
  await user.click(screen.getByRole('button', { name: 'Open picker 0' }))
  await user.click(await screen.findByRole('button', { name: 'project' }))
  await screen.findByRole('button', { name: 'research' })
  await user.click(screen.getByRole('button', { name: '取消' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(page.onSelect).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Open picker 0' }))
  expect(screen.getByRole('button', { name: 'notes' })).toBeTruthy()
  await user.click(screen.getByRole('button', { name: '选择' }))
  expect(page.onSelect).toHaveBeenCalledExactlyOnceWith(root)
})
