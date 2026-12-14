import { validateRetrievalSearch } from '#legacy/features/workbench/retrieval/lib/search-state'
import { RetrievalPage } from '#legacy/features/workbench/retrieval/page'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/retrieval')({
  validateSearch: validateRetrievalSearch,
  component: RetrievalPage,
})
