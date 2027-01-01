import i18n from '#legacy/i18n/core'
import { normalizeOvClientError } from '#legacy/shared/api/ov-client'
import type { VikingFsEntry } from '#legacy/shared/types/viking-fs'

import {
  copyResource,
  createDirectory,
  listDirectory,
  loadLiveMounts,
  mountLiveContext,
  moveResource,
  parseLiveContextMetadata,
  readTextDocument,
  removeResource,
  statResource,
  unmountLiveContext,
} from './api'
import type { MountInput } from './model'
import { assertResourceIdle } from './processing'
import {
  assertMutationBoundary,
  isWithinRoot,
  nameFromVikingUri,
  normalizeVikingUri,
  parentVikingUri,
} from './uri'

export class RelocationError extends Error {
  constructor(
    source: string,
    target: string,
    completed: number,
    detail: unknown,
    kind: 'copy' | 'move' = 'move',
  ) {
    super(
      i18n.t(
        kind === 'copy'
          ? 'arranger:errors.copyFailed'
          : 'arranger:errors.relocationFailed',
        {
          source,
          target,
          completed,
          detail: normalizeOvClientError(detail).message,
        },
      ),
      { cause: detail },
    )
  }
}

async function moveLiveContext(
  source: string,
  mount: MountInput,
): Promise<void> {
  await mountLiveContext(mount)
  try {
    await unmountLiveContext(source)
  } catch (error) {
    try {
      await unmountLiveContext(mount.node_uri)
    } catch (rollbackError) {
      throw new Error(
        i18n.t('arranger:errors.liveContextRollbackFailed', {
          source,
          target: mount.node_uri,
          detail: normalizeOvClientError(error).message,
          rollbackDetail: normalizeOvClientError(rollbackError).message,
        }),
        { cause: error },
      )
    }
    throw new Error(
      i18n.t('arranger:errors.liveContextMoveRolledBack', {
        source,
        target: mount.node_uri,
        detail: normalizeOvClientError(error).message,
      }),
      { cause: error },
    )
  }
}

async function assertAbsent(uri: string): Promise<void> {
  try {
    await statResource(uri)
  } catch (error) {
    if (normalizeOvClientError(error).code === 'NOT_FOUND') return
    throw error
  }
  throw new Error(i18n.t('arranger:errors.destinationExists', { uri }))
}

async function children(uri: string): Promise<VikingFsEntry[]> {
  const entries: VikingFsEntry[] = []
  let offset = 0
  for (;;) {
    const page = await listDirectory(uri, offset, 500)
    for (const entry of page.entries) {
      if (parentVikingUri(entry.uri) !== normalizeVikingUri(uri)) {
        throw new Error(i18n.t('arranger:errors.preflightFailed'))
      }
      entries.push({ ...entry, uri: normalizeVikingUri(entry.uri) })
    }
    if (!page.hasMore) return entries
    if (page.nextOffset <= offset) {
      throw new Error(i18n.t('arranger:errors.preflightFailed'))
    }
    offset = page.nextOffset
  }
}

/** Preflight the entire subtree before making any changes; never retry writes. */
export async function relocateResource(options: {
  kind?: 'copy' | 'move'
  mount?: MountInput
  rootUri: string
  source: VikingFsEntry
  target: string
}): Promise<string> {
  const kind = options.kind ?? 'move'
  const root = normalizeVikingUri(options.rootUri)
  const source = normalizeVikingUri(options.source.uri)
  const target = normalizeVikingUri(options.target)
  if (!isWithinRoot(source, root)) {
    throw new Error(i18n.t('arranger:validation.destinationOutsideRoot'))
  }
  // Same-path requests are harmless, including normalized trailing slashes.
  if (kind === 'move' && source === target && source !== root) return target
  assertMutationBoundary(source, target, root)
  await assertResourceIdle(source)
  const index = await loadLiveMounts(root)
  if (!index.complete) {
    throw new Error(i18n.t('arranger:errors.mountInventoryIncomplete'))
  }
  await assertAbsent(target)
  if (!(await statResource(parentVikingUri(target))).isDir) {
    throw new Error(i18n.t('arranger:errors.destinationParentNotDirectory'))
  }

  const directories: VikingFsEntry[] = []
  const files: Array<{ entry: VikingFsEntry; mount?: MountInput }> = []
  const destination = (uri: string) => `${target}${uri.slice(source.length)}`
  const visit = async (entry: VikingFsEntry): Promise<void> => {
    const uri = normalizeVikingUri(entry.uri)
    const nodeUri = destination(uri)
    if (index.mounts.has(nodeUri)) {
      throw new Error(
        i18n.t('arranger:errors.destinationExists', { uri: nodeUri }),
      )
    }
    if (entry.isDir) {
      directories.push({ ...entry, uri })
      for (const child of await children(uri)) await visit(child)
      return
    }
    const indexed = index.mounts.get(uri)
    const metadata =
      indexed || uri.toLowerCase().endsWith('.md')
        ? parseLiveContextMetadata((await readTextDocument(uri)).content)
        : null
    if (indexed || metadata) {
      const config = { ...indexed, ...metadata }
      if (!config.tool_uri) {
        throw new Error(
          i18n.t('arranger:errors.liveContextMutationRequired', { uri }),
        )
      }
      files.push({
        entry: { ...entry, uri },
        mount: {
          arguments: config.arguments || {},
          description: config.description,
          tags: indexed?.tags,
          timeout_seconds: config.timeout_seconds ?? 60,
          title: config.title || nameFromVikingUri(uri),
          tool_uri: config.tool_uri,
          ...(uri === source ? options.mount : undefined),
          node_uri: nodeUri,
        },
      })
    } else {
      files.push({ entry: { ...entry, uri } })
    }
  }
  await visit(await statResource(source))
  const liveFiles = new Set(
    files.filter((file) => file.mount).map((file) => file.entry.uri),
  )
  if (
    [...index.mounts.keys()].some(
      (uri) => isWithinRoot(uri, source) && !liveFiles.has(uri),
    )
  ) {
    throw new Error(i18n.t('arranger:errors.mountInventoryIncomplete'))
  }

  let completed = 0
  let current = source
  try {
    // A single directory move preserves metadata and refreshes parents once.
    if (kind === 'move' && directories.length && !liveFiles.size) {
      await moveResource(source, target)
      return target
    }
    for (const directory of directories) {
      current = directory.uri
      await createDirectory(
        destination(current),
        directory.overview || directory.abstract || undefined,
      )
    }
    for (const file of files) {
      current = file.entry.uri
      if (file.mount) {
        await assertAbsent(file.mount.node_uri)
        if (kind === 'copy') {
          await mountLiveContext(file.mount)
        } else {
          await moveLiveContext(current, file.mount)
        }
      } else if (kind === 'copy') {
        await copyResource(current, destination(current), false)
      } else {
        await moveResource(current, destination(current))
      }
      completed += 1
    }
    if (kind === 'copy') return target
    const sourceDirectories = new Set(
      directories.map((directory) => directory.uri),
    )
    for (const directory of directories) {
      current = directory.uri
      // Only the original directories may remain; reject new files or folders.
      if (
        (await children(current)).some(
          (entry) => !entry.isDir || !sourceDirectories.has(entry.uri),
        )
      ) {
        throw new Error(
          i18n.t('arranger:errors.directoryChanged', { uri: current }),
        )
      }
    }
    if (directories.length) {
      current = source
      // Delete the subtree once to avoid refreshing directories we will delete.
      // The existing API cannot make the validation and removal atomic.
      await removeResource(source, true)
    }
  } catch (error) {
    throw new RelocationError(
      current,
      destination(current),
      completed,
      error,
      kind,
    )
  }
  return target
}
