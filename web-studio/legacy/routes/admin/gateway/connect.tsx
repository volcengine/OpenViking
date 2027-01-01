import { createFileRoute } from '@tanstack/react-router'

import { ConnectPage } from '#legacy/features/admin/gateway/components/connect-page'
import { parseConnectSearch } from '#legacy/features/admin/gateway/lib/search'

export const Route = createFileRoute('/admin/gateway/connect')({
  validateSearch: parseConnectSearch,
  component: ConnectPage,
})
