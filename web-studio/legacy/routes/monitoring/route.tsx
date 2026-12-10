import { MonitoringRoute } from '#legacy/features/workbench/monitoring/page'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/monitoring')({
  component: MonitoringRoute,
})
