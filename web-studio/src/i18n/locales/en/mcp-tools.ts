const mcpTools = {
  title: 'MCP tools',
  description:
    'Choose which tools the MCP endpoint exposes to your account identity. This applies to every MCP client connected as you; hidden tools disappear from tool discovery and calls to them fail.',
  saved: 'MCP tool visibility saved',
  loadFailed: 'Failed to load MCP tool settings',
  inheritedHint: 'Following the deployment default.',
  customHint: 'Custom allowlist active for your user.',
  toolsCount: '{{count}} of {{total}} tools visible',
  followDefault: 'Use deployment default',
  customize: 'Customize',
  selectAll: 'Select all',
  hideAll: 'Hide all',
  save: 'Save',
  deploymentDefaultTools: 'Deployment default: {{tools}}',
  noDefault: 'Deployment default: all tools',
  emptyTools: 'No MCP tools are currently registered.',
} as const

export default mcpTools
