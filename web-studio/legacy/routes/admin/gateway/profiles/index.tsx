import { createFileRoute } from '@tanstack/react-router'

import { ProfilesPage } from '#legacy/features/admin/gateway/components/profiles-page'

export const Route = createFileRoute('/admin/gateway/profiles/')({
  component: ProfilesPage,
})
