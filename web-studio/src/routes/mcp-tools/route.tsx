import { McpToolsPage } from '#/features/workbench/mcp-tools/page'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/mcp-tools')({
  component: McpToolsPage,
})
