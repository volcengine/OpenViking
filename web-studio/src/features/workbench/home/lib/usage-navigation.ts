import { validateFilesystemSearch } from '#/shared/lib/filesystem-search'

export function validateUsageSearch(search: Record<string, unknown>) {
  const { file, uri, panel, session } = validateFilesystemSearch(search)
  return { file, uri, panel, session }
}
