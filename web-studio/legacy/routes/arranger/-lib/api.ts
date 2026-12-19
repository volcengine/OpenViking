import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { parse as parseYaml } from 'yaml'

import i18n from '#legacy/i18n/core'
import {
  getFsStat,
  getOvClient,
  getOvResult,
  isOvClientError,
  normalizeOvClientError,
  postFsMkdir,
} from '#legacy/shared/api/ov-client'
import { fileNameFromUri, normalizeFsEntries } from '#legacy/shared/lib/viking-fs'
import type { VikingFsEntry } from '#legacy/shared/types/viking-fs'

import type {
  JsonSchema,
  LiveContextMount,
  LiveMountIndex,
  LoadedDirectory,
  McpCatalog,
  McpCatalogServer,
  McpCatalogTool,
  MountInput,
  MutationKind,
  TextDocument,
} from './model'
import { assertMutationBoundary, isWithinRoot, normalizeVikingUri } from './uri'

type Envelope<T> = {
  has_more?: boolean
  result: T
  status: string
}

const SAVE_RETRY_DELAYS_MS = [250, 500, 1_000, 2_000, 4_000]

function isRetryableWriteConflict(error: unknown): boolean {
  if (!isOvClientError(error) || error.code !== 'CONFLICT') return false
  return (
    error.details !== null &&
    typeof error.details === 'object' &&
    'retryable' in error.details &&
    error.details.retryable === true
  )
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function apiBaseUrl(): string {
  return getOvClient().getOptions().baseUrl
}

type ApiResource =
  | 'filesystemStat'
  | 'mcpMountList'
  | 'mcpServerList'
  | 'mcpToolCatalog'

function invalidApiResponse(resource: ApiResource, value: unknown): Error {
  if (typeof value === 'string' && /<!doctype\s+html|<html[\s>]/i.test(value)) {
    return new Error(i18n.t('arranger:errors.studioHtmlResponse'))
  }
  return new Error(
    i18n.t('arranger:errors.invalidApiResponse', {
      resource: i18n.t(`arranger:apiResources.${resource}`),
    }),
  )
}

export function parseMcpServers(
  value: unknown,
): Array<Omit<McpCatalogServer, 'tools'>> {
  const servers = Array.isArray(value)
    ? value
    : value &&
        typeof value === 'object' &&
        'servers' in value &&
        Array.isArray(value.servers)
      ? value.servers
      : null
  if (!servers) throw invalidApiResponse('mcpServerList', value)
  if (
    servers.some(
      (server) =>
        !server ||
        typeof server !== 'object' ||
        !('name' in server) ||
        typeof server.name !== 'string' ||
        !server.name,
    )
  ) {
    throw invalidApiResponse('mcpServerList', value)
  }
  return servers.map((server) => {
    const parsedServer = server as { name: string; root_uri?: unknown }
    return {
      name: parsedServer.name,
      root_uri:
        typeof parsedServer.root_uri === 'string' && parsedServer.root_uri
          ? normalizeVikingUri(parsedServer.root_uri)
          : 'viking://agent/tools',
    }
  })
}

export function parseMcpMounts(value: unknown): LiveContextMount[] {
  const mounts = Array.isArray(value)
    ? value
    : value &&
        typeof value === 'object' &&
        'mounts' in value &&
        Array.isArray(value.mounts)
      ? value.mounts
      : null
  if (!mounts) throw invalidApiResponse('mcpMountList', value)
  return mounts as LiveContextMount[]
}

export function parseMcpTools(
  server: string,
  value: unknown,
  rootUri = 'viking://agent/tools',
): McpCatalogTool[] {
  const tools =
    value &&
    typeof value === 'object' &&
    'tools' in value &&
    Array.isArray(value.tools)
      ? value.tools
      : null
  if (!tools) throw invalidApiResponse('mcpToolCatalog', value)
  return tools.map((document) => {
    if (
      !document ||
      typeof document !== 'object' ||
      !('tool' in document) ||
      !document.tool ||
      typeof document.tool !== 'object' ||
      !('name' in document.tool) ||
      typeof document.tool.name !== 'string'
    ) {
      throw invalidApiResponse('mcpToolCatalog', value)
    }
    const tool = document.tool as Record<string, unknown>
    const name = tool.name as string
    return {
      input_revision:
        'input_revision' in document &&
        typeof document.input_revision === 'string'
          ? document.input_revision
          : '',
      revision:
        'revision' in document && typeof document.revision === 'string'
          ? document.revision
          : '',
      server,
      tool: {
        annotations:
          tool.annotations && typeof tool.annotations === 'object'
            ? (tool.annotations as Record<string, unknown>)
            : undefined,
        description:
          typeof tool.description === 'string' ? tool.description : undefined,
        inputSchema:
          tool.inputSchema && typeof tool.inputSchema === 'object'
            ? (tool.inputSchema as JsonSchema)
            : { type: 'object' },
        name,
        title: typeof tool.title === 'string' ? tool.title : undefined,
      },
      uri:
        'uri' in document && typeof document.uri === 'string'
          ? normalizeVikingUri(document.uri)
          : `${normalizeVikingUri(rootUri)}/${server}/${name}.json`,
    }
  })
}

export async function loadMcpCatalog(): Promise<McpCatalog> {
  const serverResult = await getOvResult<unknown>(
    getOvClient().instance.get('/api/v1/mcps', {
      baseURL: apiBaseUrl(),
    }),
  )
  const servers = parseMcpServers(serverResult)
  const settled = await Promise.allSettled(
    servers.map(async ({ name, root_uri }) => {
      const result = await getOvResult<unknown>(
        getOvClient().instance.get(`/api/v1/mcps/${encodeURIComponent(name)}`, {
          baseURL: apiBaseUrl(),
          params: { target_uri: root_uri },
        }),
      )
      return {
        name,
        root_uri,
        tools: parseMcpTools(name, result, root_uri),
      }
    }),
  )
  const loaded = settled.flatMap((item) =>
    item.status === 'fulfilled' ? [item.value] : [],
  )
  const failed = settled.find(
    (item): item is PromiseRejectedResult => item.status === 'rejected',
  )
  return {
    complete: !failed,
    error: failed ? normalizeOvClientError(failed.reason).message : undefined,
    servers: loaded,
    tools: loaded.flatMap((server) => server.tools),
  }
}

export async function statResource(uri: string): Promise<VikingFsEntry> {
  const normalized = normalizeVikingUri(uri)
  const result = await getOvResult<Record<string, unknown>>(
    getFsStat({ query: { uri: normalized } }),
  )
  if (
    typeof result !== 'object' ||
    (!('isDir' in result) && !('is_dir' in result))
  ) {
    throw invalidApiResponse('filesystemStat', result)
  }
  return {
    abstract: String(result.abstract ?? ''),
    isDir: Boolean(result.isDir ?? result.is_dir),
    modTime: String(result.modTime ?? result.mod_time ?? ''),
    modTimestamp: null,
    name: fileNameFromUri(normalized),
    overview: String(result.overview ?? ''),
    size: String(result.size ?? ''),
    sizeBytes:
      typeof result.size === 'number'
        ? result.size
        : typeof result.size_bytes === 'number'
          ? result.size_bytes
          : null,
    uri: normalized,
  }
}

export async function listDirectory(
  uri: string,
  offset = 0,
  limit = 200,
  recursive = false,
  detail?: 'full',
): Promise<LoadedDirectory> {
  const normalized = normalizeVikingUri(uri)
  const response = await getOvClient().instance.get<Envelope<unknown>>(
    '/api/v1/fs/ls',
    {
      baseURL: apiBaseUrl(),
      params: {
        uri: normalized,
        output: 'agent',
        detail,
        show_all_hidden: true,
        include_abstract: true,
        recursive,
        offset,
        limit,
        sort_by: 'name',
        sort_order: 'asc',
      },
    },
  )
  const entries = normalizeFsEntries(response.data.result, normalized)
  return {
    entries,
    hasMore: Boolean(response.data.has_more),
    nextOffset:
      offset +
      (Array.isArray(response.data.result)
        ? response.data.result.length
        : entries.length),
  }
}

export async function readTextDocument(uri: string): Promise<TextDocument> {
  const response = await getOvClient().instance.get<ArrayBuffer>(
    '/api/v1/content/download',
    {
      baseURL: apiBaseUrl(),
      params: { uri },
      responseType: 'arraybuffer',
    },
  )
  const bytes = new Uint8Array(response.data)
  return {
    bytes,
    content: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    sha256: bytesToHex(sha256(bytes)),
  }
}

export async function readLiveContext(uri: string): Promise<unknown> {
  return getOvResult<unknown>(
    getOvClient().instance.get('/api/v1/content/read', {
      baseURL: apiBaseUrl(),
      params: {
        uri: normalizeVikingUri(uri),
        offset: 0,
        limit: -1,
        raw: false,
      },
    }),
  )
}

export async function invokeMcpTool(
  uri: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  return getOvResult<unknown>(
    getOvClient().instance.post(
      '/api/v1/mcps/invoke',
      { uri: normalizeVikingUri(uri), arguments: args },
      { baseURL: apiBaseUrl() },
    ),
  )
}

export function hashText(content: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(content)))
}

export async function createDirectory(
  uri: string,
  description?: string,
): Promise<void> {
  await getOvResult(
    postFsMkdir({ body: { uri: normalizeVikingUri(uri), description } }),
  )
}

export async function createText(uri: string, content = ''): Promise<void> {
  await getOvClient().instance.post(
    '/api/v1/content/batch-write',
    {
      root_uri: normalizeVikingUri(uri).split('/').slice(0, -1).join('/'),
      wait: false,
      operations: [
        {
          uri: normalizeVikingUri(uri),
          content,
          mode: 'create',
          if_absent: true,
        },
      ],
    },
    { baseURL: apiBaseUrl() },
  )
}

export async function saveText(
  uri: string,
  content: string,
  expectedSha256: string,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await getOvClient().instance.post(
        '/api/v1/content/batch-write',
        {
          root_uri: normalizeVikingUri(uri).split('/').slice(0, -1).join('/'),
          wait: false,
          operations: [
            {
              uri: normalizeVikingUri(uri),
              content,
              mode: 'replace',
              expected_sha256: expectedSha256,
            },
          ],
        },
        { baseURL: apiBaseUrl() },
      )
      return
    } catch (error) {
      if (
        attempt >= SAVE_RETRY_DELAYS_MS.length ||
        !isRetryableWriteConflict(error)
      ) {
        throw error
      }
      await delay(SAVE_RETRY_DELAYS_MS[attempt])
    }
  }
}

export async function copyResource(
  source: string,
  target: string,
  recursive: boolean,
): Promise<void> {
  await getOvClient().instance.post(
    '/api/v1/fs/cp',
    {
      from_uri: normalizeVikingUri(source),
      to_uri: normalizeVikingUri(target),
      recursive,
    },
    { baseURL: apiBaseUrl() },
  )
}

export async function moveResource(
  source: string,
  target: string,
): Promise<void> {
  await getOvResult(
    getOvClient().instance.post(
      '/api/v1/fs/mv',
      {
        from_uri: normalizeVikingUri(source),
        to_uri: normalizeVikingUri(target),
      },
      { baseURL: apiBaseUrl() },
    ),
  )
}

export async function removeResource(
  uri: string,
  recursive: boolean,
  wait = false,
): Promise<void> {
  await getOvResult(
    getOvClient().instance.delete('/api/v1/fs', {
      baseURL: apiBaseUrl(),
      params: { uri: normalizeVikingUri(uri), recursive, wait },
    }),
  )
}

export async function loadLiveMounts(rootUri: string): Promise<LiveMountIndex> {
  try {
    const mountResult = await getOvResult<unknown>(
      getOvClient().instance.get('/api/v1/mcps/mounts', {
        baseURL: apiBaseUrl(),
      }),
    )
    const mounts = new Map<string, LiveContextMount>()
    for (const mount of parseMcpMounts(mountResult)) {
      if (isWithinRoot(mount.node_uri, rootUri)) {
        mounts.set(normalizeVikingUri(mount.node_uri), mount)
      }
    }
    return {
      complete: true,
      mounts,
    }
  } catch (error) {
    return {
      complete: false,
      error: normalizeOvClientError(error).message,
      mounts: new Map(),
    }
  }
}

export async function mountLiveContext(
  input: MountInput,
  wait = false,
): Promise<void> {
  await getOvResult(
    getOvClient().instance.post(
      '/api/v1/mcps/mount',
      {
        ...input,
        node_uri: normalizeVikingUri(input.node_uri),
        wait,
      },
      { baseURL: apiBaseUrl() },
    ),
  )
}

export async function batchMountLiveContexts(
  mounts: MountInput[],
): Promise<BatchLiveContextResult> {
  const response = await getOvClient().instance.post<
    Envelope<BatchLiveContextResult>
  >(
    '/api/v1/mcps/batch-mount',
    {
      mounts: mounts.map((mount) => ({
        ...mount,
        node_uri: normalizeVikingUri(mount.node_uri),
      })),
      wait: false,
    },
    { baseURL: apiBaseUrl() },
  )
  return response.data.result
}

export async function unmountLiveContext(
  nodeUri: string,
  wait = false,
): Promise<void> {
  await getOvResult(
    getOvClient().instance.delete('/api/v1/mcps/mount', {
      baseURL: apiBaseUrl(),
      params: { node_uri: normalizeVikingUri(nodeUri), wait },
    }),
  )
}

export async function batchUnmountLiveContexts(
  nodeUris: string[],
): Promise<BatchLiveContextResult> {
  const response = await getOvClient().instance.post<
    Envelope<BatchLiveContextResult>
  >(
    '/api/v1/mcps/batch-unmount',
    {
      node_uris: nodeUris.map(normalizeVikingUri),
      wait: false,
    },
    { baseURL: apiBaseUrl() },
  )
  return response.data.result
}

export type BatchLiveContextResult = {
  total: number
  succeeded: string[]
  failed: Array<{
    node_uri: string
    code: string
    message: string
    applied: boolean
  }>
  not_attempted: string[]
}

export function isLiveContextDocument(content: string): boolean {
  return parseLiveContextMetadata(content) !== null
}

export function parseLiveContextMetadata(
  content: string,
): Partial<MountInput> | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)
  if (!match) return null
  try {
    const metadata = parseYaml(match[1]) as Record<string, unknown> | null
    if (metadata?.type !== 'OpenViking Live Context') return null
    const extension =
      metadata['x-openviking'] && typeof metadata['x-openviking'] === 'object'
        ? (metadata['x-openviking'] as Record<string, unknown>)
        : {}
    return {
      arguments:
        extension.args && typeof extension.args === 'object'
          ? (extension.args as Record<string, unknown>)
          : {},
      description:
        typeof metadata.description === 'string'
          ? metadata.description
          : undefined,
      timeout_seconds:
        typeof extension.timeout_seconds === 'number'
          ? extension.timeout_seconds
          : 60,
      title: typeof metadata.title === 'string' ? metadata.title : undefined,
      tool_uri:
        typeof extension.definition === 'string'
          ? extension.definition
          : undefined,
    }
  } catch {
    return {}
  }
}

async function assertOrdinaryFile(uri: string): Promise<void> {
  if (!uri.toLowerCase().endsWith('.md')) return
  const document = await readTextDocument(uri)
  if (isLiveContextDocument(document.content)) {
    throw new Error(
      i18n.t('arranger:errors.liveContextMutationRequired', { uri }),
    )
  }
}

export async function preflightOrdinaryMutation(options: {
  kind: MutationKind
  rootUri: string
  source: VikingFsEntry
  target?: string
  liveIndex: LiveMountIndex
}): Promise<void> {
  const { liveIndex, rootUri, source, target } = options
  assertMutationBoundary(source.uri, target, rootUri)
  if (!liveIndex.complete) {
    throw new Error(i18n.t('arranger:errors.mountInventoryIncomplete'))
  }
  if (liveIndex.mounts.has(normalizeVikingUri(source.uri))) {
    throw new Error(i18n.t('arranger:errors.liveContextMutationOnly'))
  }
  if (target && liveIndex.mounts.has(normalizeVikingUri(target))) {
    throw new Error(i18n.t('arranger:errors.destinationLiveContext'))
  }

  if (!source.isDir) {
    await assertOrdinaryFile(source.uri)
    return
  }

  const prefix = `${normalizeVikingUri(source.uri)}/`
  if ([...liveIndex.mounts.keys()].some((uri) => uri.startsWith(prefix))) {
    throw new Error(i18n.t('arranger:errors.directoryContainsLiveContext'))
  }

  let offset = 0
  for (;;) {
    let page: LoadedDirectory
    try {
      page = await listDirectory(source.uri, offset, 500, true)
      await Promise.all(
        page.entries
          .filter((entry) => !entry.isDir)
          .map((entry) => assertOrdinaryFile(entry.uri)),
      )
    } catch (error) {
      throw new Error(
        i18n.t('arranger:errors.preflightFailedWithDetail', {
          detail: normalizeOvClientError(error).message,
        }),
      )
    }
    if (!page.hasMore) return
    if (page.nextOffset <= offset) {
      throw new Error(i18n.t('arranger:errors.preflightFailed'))
    }
    offset = page.nextOffset
  }
}

export async function mutateOrdinaryResource(options: {
  kind: MutationKind
  rootUri: string
  source: VikingFsEntry
  target?: string
  liveIndex: LiveMountIndex
}): Promise<void> {
  if (options.kind === 'delete') {
    assertMutationBoundary(options.source.uri, undefined, options.rootUri)
    if (!options.liveIndex.complete) {
      throw new Error(i18n.t('arranger:errors.mountInventoryIncomplete'))
    }
    const source = normalizeVikingUri(options.source.uri)
    const entries = new Map<string, VikingFsEntry>([
      [source, { ...options.source, uri: source }],
    ])
    if (options.source.isDir) {
      let offset = 0
      for (;;) {
        const page = await listDirectory(source, offset, 500, true)
        for (const entry of page.entries) {
          const uri = normalizeVikingUri(entry.uri)
          if (uri === source || !isWithinRoot(uri, source)) {
            throw new Error(i18n.t('arranger:errors.preflightFailed'))
          }
          entries.set(uri, { ...entry, uri })
        }
        if (!page.hasMore) break
        if (page.nextOffset <= offset) {
          throw new Error(i18n.t('arranger:errors.preflightFailed'))
        }
        offset = page.nextOffset
      }
    }

    // Classify the complete subtree before deleting anything.
    const files: Array<{ uri: string; live: boolean }> = []
    const directories: string[] = []
    for (const entry of entries.values()) {
      if (entry.isDir) {
        directories.push(entry.uri)
        continue
      }
      const liveDocument = entry.uri.toLowerCase().endsWith('.md')
        ? isLiveContextDocument((await readTextDocument(entry.uri)).content)
        : false
      files.push({
        uri: entry.uri,
        live: liveDocument || options.liveIndex.mounts.has(entry.uri),
      })
    }
    for (const file of files) {
      if (file.live) {
        await unmountLiveContext(file.uri, true)
      } else {
        await removeResource(file.uri, false, true)
      }
    }
    // Remove generated sidecars together with the directory after its files.
    directories.sort((a, b) => b.split('/').length - a.split('/').length)
    for (const uri of directories) {
      await removeResource(uri, true, true)
    }
    return
  }
  await preflightOrdinaryMutation(options)
  if (options.target) {
    await copyResource(options.source.uri, options.target, options.source.isDir)
  }
}
