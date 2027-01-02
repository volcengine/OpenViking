import { beforeEach, expect, it, vi } from 'vitest'
import type * as OvClient from '#/shared/api/ov-client'
import { loadLiveMounts } from './api'

const get = vi.hoisted(() => vi.fn())
vi.mock('#/shared/api/ov-client', async (importOriginal) => ({
  ...(await importOriginal<typeof OvClient>()),
  getOvClient: () => ({
    getOptions: () => ({ baseUrl: 'http://localhost' }),
    instance: { get },
  }),
}))

const root = 'viking://resources/project'
const mount = { node_uri: root + '/weather.md' }

function page(mounts: unknown[], next_offset?: number | null) {
  return {
    status: 200,
    headers: {},
    data: { status: 'ok', result: { mounts, next_offset } },
  }
}

beforeEach(() => get.mockReset())

it('follows the server offset even when filtering left the page empty', async () => {
  get
    .mockResolvedValueOnce(page([], 100))
    .mockResolvedValueOnce(page([mount], null))
  const index = await loadLiveMounts(root)
  expect(get.mock.calls.map(([, config]) => config.params.offset)).toEqual([
    0, 100,
  ])
  expect(index.complete).toBe(true)
  expect(index.mounts.get(mount.node_uri)).toEqual(mount)
})

it.each([100, 0, 100.5])(
  'stops on invalid next_offset %s and discards partial mounts',
  async (next) => {
    get
      .mockResolvedValueOnce(page([mount], 100))
      .mockResolvedValueOnce(page([], next))
      .mockResolvedValueOnce(page([]))
    const index = await loadLiveMounts(root)
    expect(get).toHaveBeenCalledTimes(2)
    expect(index.complete).toBe(false)
    expect(index.mounts.size).toBe(0)
  },
)
