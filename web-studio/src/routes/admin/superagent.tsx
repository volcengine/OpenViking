import { SuperagentPage } from '#/features/superagent/page'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/admin/superagent')({
  component: SuperagentPage,
})
