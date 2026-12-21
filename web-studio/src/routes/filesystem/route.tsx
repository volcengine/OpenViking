import { validateFilesystemSearch } from '#/shared/lib/filesystem-search'
import { FilesystemRoute } from '#/features/workbench/filesystem/page'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/filesystem')({
  validateSearch: validateFilesystemSearch,
  component: FilesystemRoute,
})
