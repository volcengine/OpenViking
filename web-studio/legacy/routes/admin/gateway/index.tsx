import { createFileRoute } from '@tanstack/react-router'

import { OverviewPage } from '#legacy/features/admin/gateway/components/overview-page'

export const Route = createFileRoute('/admin/gateway/')({
  component: OverviewPage,
})
