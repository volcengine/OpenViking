import {
  deleteResources,
  getContentAbstract,
  getContentOverview,
  getContentRead,
  getFsLs,
  getFsStat,
  getFsTree,
  getOvResult,
  normalizeOvClientError,
  postContentWrite,
  postResourcesCp,
  postResourcesMv,
  unwrapOvResponse,
} from '#/shared/api/ov-client/index'
import {
  fetchFind,
  fetchFindAllTypes,
  fetchSearch,
} from '#/shared/api/retrieval'
import type {
  ContentReadResult,
  ContentWriteResult,
} from '@ov-server/api/v1/content'
import type {
  FSListResult,
  FSStatResult,
  FSTreeResult,
} from '@ov-server/api/v1/fs'

import {
  fileNameFromUri,
  formatModTime,
  normalizeDirUri,
  normalizeFsEntries,
  normalizeReadContent,
} from '#/shared/lib/viking-fs'
import type {
  VikingApiError,
  VikingFsEntry,
  VikingListQueryOptions,
  VikingListResult,
  VikingReadQueryOptions,
  VikingReadResult,
  VikingTreeQueryOptions,
  VikingTreeResult,
} from '#/shared/types/viking-fs'

function toVikingApiError(error: unknown): VikingApiError {
  const normalized = normalizeOvClientError(error)
  return {
    code: normalized.code,
    message: normalized.message,
    statusCode: normalized.statusCode,
    details: normalized.details,
  }
}

export async function fetchFsList(
  uri: string,
  options: VikingListQueryOptions = {},
): Promise<VikingListResult> {
  const normalizedUri = normalizeDirUri(uri)

  try {
    const response = await getFsLs({
      query: {
        uri: normalizedUri,
        output: options.output ?? 'agent',
        show_all_hidden: options.showAllHidden ?? true,
        node_limit: options.nodeLimit,
        offset: options.offset,
        limit: options.limit,
        abs_limit: options.absLimit,
        recursive: options.recursive,
        simple: options.simple,
        sort_by: options.sortBy ?? 'mtime',
        sort_order: options.sortOrder ?? 'desc',
      } as Parameters<typeof getFsLs>[0]['query'] & { offset?: number },
    })
    const result = unwrapOvResponse<FSListResult>(response)
    const hasMore =
      (response.data as { has_more?: boolean } | null)?.has_more === true

    return {
      uri: normalizedUri,
      entries: normalizeFsEntries(result, normalizedUri),
      // Normalization hides summary files; offsets count the raw server entries.
      nextOffset:
        hasMore && result.length > 0
          ? (options.offset ?? 0) + result.length
          : undefined,
    }
  } catch (error) {
    throw toVikingApiError(error)
  }
}

export async function fetchFsTree(
  rootUri: string,
  options: VikingTreeQueryOptions = {},
): Promise<VikingTreeResult> {
  const normalizedRootUri = normalizeDirUri(rootUri)

  try {
    const result = await getOvResult<FSTreeResult>(
      getFsTree({
        query: {
          uri: normalizedRootUri,
          output: options.output ?? 'agent',
          show_all_hidden: options.showAllHidden ?? true,
          node_limit: options.nodeLimit,
          limit: options.limit,
          abs_limit: options.absLimit,
          level_limit: options.levelLimit ?? 3,
        },
      }),
    )

    return {
      rootUri: normalizedRootUri,
      nodes: normalizeFsEntries(result, normalizedRootUri),
    }
  } catch (error) {
    throw toVikingApiError(error)
  }
}

export async function fetchFileContent(
  uri: string,
  options: VikingReadQueryOptions = {},
): Promise<VikingReadResult> {
  const offset = options.offset ?? 0
  const limit = options.limit ?? -1

  try {
    const result = await getOvResult<ContentReadResult>(
      getContentRead({
        query: {
          uri,
          offset,
          limit,
          raw: options.raw,
        } as Parameters<typeof getContentRead>[0]['query'] & { raw?: boolean },
      }),
    )

    const content = normalizeReadContent(result)

    return {
      uri,
      content,
      offset,
      limit,
      truncated: limit >= 0,
    }
  } catch (error) {
    throw toVikingApiError(error)
  }
}

export async function fetchDirectoryLevelContent(
  uri: string,
  level: 'abstract' | 'overview',
): Promise<string> {
  try {
    const request =
      level === 'abstract'
        ? getContentAbstract({ query: { uri: normalizeDirUri(uri) } })
        : getContentOverview({ query: { uri: normalizeDirUri(uri) } })
    const result = await getOvResult<unknown>(request)
    return normalizeReadContent(result)
  } catch (error) {
    throw toVikingApiError(error)
  }
}

export async function fetchDirectorySidecarContent(
  uri: string,
  level: 'abstract' | 'overview',
): Promise<string> {
  const directoryUri = normalizeDirUri(uri)
  if (directoryUri === 'viking://') return ''
  const sidecarUri = `${directoryUri}.${level}.md`
  const result = await fetchFileContent(sidecarUri, {
    limit: -1,
    raw: true,
  })
  return result.content
}

export async function fetchFsStat(
  uri: string,
  options: { throwOnError?: boolean } = {},
): Promise<VikingFsEntry> {
  try {
    const result = await getOvResult<FSStatResult>(
      getFsStat({ query: { uri } }),
    )
    const data = result as Record<string, unknown>
    const rawModTime = data.mod_time ?? data.modTime ?? data.modified_at ?? ''
    return {
      uri,
      name: fileNameFromUri(uri),
      isDir: Boolean(data.is_dir ?? data.isDir ?? uri.endsWith('/')),
      size: String(data.size ?? ''),
      sizeBytes:
        typeof data.size_bytes === 'number'
          ? data.size_bytes
          : typeof data.size === 'number'
            ? data.size
            : null,
      modTime: formatModTime(rawModTime),
      modTimestamp: null,
      abstract: String(data.abstract ?? ''),
      overview: String(data.overview ?? ''),
    }
  } catch (error) {
    // Callers that need to surface read failures (e.g. clicking a missing or
    // unauthorized URI) opt in; the default keeps the lenient synthetic entry.
    if (options.throwOnError) throw toVikingApiError(error)
    return {
      uri,
      name: fileNameFromUri(uri),
      isDir: uri.endsWith('/'),
      size: '',
      sizeBytes: null,
      modTime: '',
      modTimestamp: null,
      abstract: '',
      overview: '',
    }
  }
}

function assertSharedResourceUri(uri: string): void {
  const normalized = uri.replace(/\/$/, '')
  if (!normalized.startsWith('viking://resources/')) {
    // Internal guard: the localized UI prevents this path.
    // eslint-disable-next-line studio-i18n/no-literal-message
    throw new Error('Only shared resources are allowed')
  }
}

export async function transferSharedResource(
  operation: 'copy' | 'move',
  fromUri: string,
  toUri: string,
  isDirectory: boolean,
): Promise<{ semanticStatus?: string }> {
  assertSharedResourceUri(fromUri)
  assertSharedResourceUri(toUri)
  const from = fromUri.replace(/\/$/, '')
  const to = toUri.replace(/\/$/, '')
  try {
    if (operation === 'move') {
      await getOvResult(
        postResourcesMv({ body: { from_uri: from, to_uri: to } }),
      )
      return {}
    }
    const result = await getOvResult<Record<string, unknown>>(
      postResourcesCp({
        body: { from_uri: from, to_uri: to, recursive: isDirectory },
      }),
    )
    return {
      semanticStatus:
        typeof result.semantic_status === 'string'
          ? result.semantic_status
          : undefined,
    }
  } catch (error) {
    throw toVikingApiError(error)
  }
}

export async function deleteSharedResource(
  uri: string,
  isDirectory: boolean,
): Promise<{ semanticStatus?: string }> {
  if (!uri.replace(/\/$/, '').startsWith('viking://resources/')) {
    // Internal guard: the localized UI prevents this path.
    // eslint-disable-next-line studio-i18n/no-literal-message
    throw new Error('Only shared resources can be deleted')
  }
  try {
    const result = await getOvResult<Record<string, unknown>>(
      deleteResources({
        query: { uri, recursive: isDirectory, wait: true },
      }),
    )
    return {
      semanticStatus:
        typeof result.semantic_status === 'string'
          ? result.semantic_status
          : undefined,
    }
  } catch (error) {
    throw toVikingApiError(error)
  }
}

export async function saveFileContent(
  uri: string,
  content: string,
): Promise<void> {
  try {
    await getOvResult<ContentWriteResult>(
      postContentWrite({
        body: {
          uri,
          content,
          mode: 'replace',
          wait: false,
        },
      }),
    )
  } catch (error) {
    throw toVikingApiError(error)
  }
}

export { fetchFind, fetchFindAllTypes, fetchSearch }
