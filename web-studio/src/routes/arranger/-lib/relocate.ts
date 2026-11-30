import i18n from '#/i18n/core'
import { normalizeOvClientError } from '#/shared/api/ov-client'
import type { VikingFsEntry } from '#/shared/types/viking-fs'

import { copyResource, moveResource, statResource } from './api'
import { assertResourceIdle } from './processing'
import {
  assertMutationBoundary,
  isWithinRoot,
  normalizeVikingUri,
  parentVikingUri,
} from './uri'

export class RelocationError extends Error {
  constructor(
    source: string,
    target: string,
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
          detail: normalizeOvClientError(detail).message,
        },
      ),
      { cause: detail },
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

/** Transfer the entire resource through OV, including its mount metadata. */
export async function relocateResource(options: {
  kind?: 'copy' | 'move'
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
  if (kind === 'move' && source === target && source !== root) return target
  assertMutationBoundary(source, target, root)
  await assertResourceIdle(source)
  await assertAbsent(target)
  if (!(await statResource(parentVikingUri(target))).isDir) {
    throw new Error(i18n.t('arranger:errors.destinationParentNotDirectory'))
  }
  const entry = await statResource(source)
  try {
    if (kind === 'copy') {
      await copyResource(source, target, entry.isDir)
    } else {
      await moveResource(source, target)
    }
  } catch (error) {
    throw new RelocationError(source, target, error, kind)
  }
  return target
}
