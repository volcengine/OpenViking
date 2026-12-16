import { beforeEach, describe, expect, it, vi } from 'vitest'
import type * as OvClient from '#/shared/api/ov-client/index'

import {
  deleteSharedResource,
  fetchDirectorySidecarContent,
  fetchFsList,
  fetchFsStat,
  transferSharedResource,
} from '#/features/workbench/resources/lib/api'

const {
  deleteResourcesMock,
  getContentReadMock,
  getFsLsMock,
  getFsStatMock,
  postResourcesCpMock,
  postResourcesMvMock,
} = vi.hoisted(() => ({
  deleteResourcesMock: vi.fn(),
  getContentReadMock: vi.fn(),
  getFsLsMock: vi.fn(),
  getFsStatMock: vi.fn(),
  postResourcesCpMock: vi.fn(),
  postResourcesMvMock: vi.fn(),
}))

vi.mock('#/shared/api/ov-client/index', async (importOriginal) => {
  const original = await importOriginal<typeof OvClient>()
  return {
    ...original,
    deleteResources: deleteResourcesMock,
    getContentRead: getContentReadMock,
    getFsLs: getFsLsMock,
    getFsStat: getFsStatMock,
    postResourcesCp: postResourcesCpMock,
    postResourcesMv: postResourcesMvMock,
  }
})

beforeEach(() => {
  deleteResourcesMock.mockReset()
  deleteResourcesMock.mockResolvedValue({
    data: { status: 'ok', result: { semantic_status: 'complete' } },
    headers: {},
    status: 200,
  })
  postResourcesCpMock.mockReset()
  postResourcesCpMock.mockResolvedValue({
    data: { status: 'ok', result: { semantic_status: 'queued' } },
    headers: {},
    status: 200,
  })
  postResourcesMvMock.mockReset()
  postResourcesMvMock.mockResolvedValue({
    data: { status: 'ok', result: {} },
    headers: {},
    status: 200,
  })
  getContentReadMock.mockReset()
  getFsLsMock.mockReset()
  getFsStatMock.mockReset()
  getFsLsMock.mockResolvedValue({
    data: { status: 'ok', result: [] },
    headers: {},
    status: 200,
  })
})

it.each(['read', 'write', 'manage', 'container', undefined])(
  'preserves the stat access level %s',
  async (access) => {
    const uri = 'viking://resources/project/'
    getFsStatMock.mockResolvedValue({
      data: { status: 'ok', result: { isDir: true, access } },
      headers: {},
      status: 200,
    })
    expect(await fetchFsStat(uri, { throwOnError: true })).toMatchObject({
      uri,
      isDir: true,
      access,
    })
  },
)

describe('fetchDirectorySidecarContent', () => {
  it.each(['abstract', 'overview'] as const)(
    'does not read a %s sidecar for the virtual root',
    async (level) => {
      await expect(
        fetchDirectorySidecarContent('viking://', level),
      ).resolves.toBe('')
      expect(getContentReadMock).not.toHaveBeenCalled()
    },
  )

  it('reads raw L0/L1 sidecars instead of the body-only semantic accessors', async () => {
    getContentReadMock.mockResolvedValue({
      data: {
        status: 'ok',
        result: '---\ndirectory: viking://resources/demo/\n---',
      },
      headers: {},
      status: 200,
    })

    await expect(
      fetchDirectorySidecarContent('viking://resources/demo/', 'abstract'),
    ).resolves.toContain('directory: viking://resources/demo/')
    expect(getContentReadMock).toHaveBeenCalledWith({
      query: {
        uri: 'viking://resources/demo/.abstract.md',
        offset: 0,
        limit: -1,
        raw: true,
      },
    })
  })
})

describe('deleteSharedResource', () => {
  it('uses the restricted endpoint and waits for index cleanup', async () => {
    await deleteSharedResource('viking://resources/project', true)

    expect(deleteResourcesMock).toHaveBeenCalledWith({
      query: { uri: 'viking://resources/project', recursive: true, wait: true },
    })
  })

  it('rejects non-shared URIs before sending a request', async () => {
    await expect(
      deleteSharedResource('viking://user/alice/resources/private', true),
    ).rejects.toThrow()
    expect(deleteResourcesMock).not.toHaveBeenCalled()
  })
})

describe('transferSharedResource', () => {
  it('copies directories recursively through the restricted endpoint', async () => {
    await expect(
      transferSharedResource(
        'copy',
        'viking://resources/source/',
        'viking://resources/copy/',
        true,
      ),
    ).resolves.toEqual({ semanticStatus: 'queued' })
    expect(postResourcesCpMock).toHaveBeenCalledWith({
      body: {
        from_uri: 'viking://resources/source',
        to_uri: 'viking://resources/copy',
        recursive: true,
      },
    })
  })

  it('moves through the restricted endpoint', async () => {
    await transferSharedResource(
      'move',
      'viking://resources/old.md',
      'viking://resources/new.md',
      false,
    )
    expect(postResourcesMvMock).toHaveBeenCalledWith({
      body: {
        from_uri: 'viking://resources/old.md',
        to_uri: 'viking://resources/new.md',
      },
    })
  })

  it('rejects a non-shared target before sending a request', async () => {
    await expect(
      transferSharedResource(
        'copy',
        'viking://resources/source',
        'viking://user/alice/resources/copy',
        true,
      ),
    ).rejects.toThrow()
    expect(postResourcesCpMock).not.toHaveBeenCalled()
  })
})

describe('fetchFsList', () => {
  it('requests newest entries before the server applies node_limit', async () => {
    await fetchFsList('viking://~/sessions', { nodeLimit: 200, detail: 'full' })

    expect(getFsLsMock).toHaveBeenCalledWith({
      query: expect.objectContaining({
        node_limit: 200,
        detail: 'full',
        sort_by: 'mtime',
        sort_order: 'desc',
      }),
    })
  })
})
