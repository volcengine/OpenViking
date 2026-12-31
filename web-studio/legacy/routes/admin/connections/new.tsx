import { ConnectionProfilesList } from '#legacy/features/connection/components/connection-profiles'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/admin/connections/new')({
  component: () => <ConnectionProfilesList editorId="new" />,
})
