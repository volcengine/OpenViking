const mcpTools = {
  title: 'MCP 工具',
  description:
    '选择 MCP 端点向你的账号身份暴露哪些工具。该设置作用于以你身份连接的所有 MCP 客户端；被隐藏的工具不会出现在工具发现中，调用会失败。',
  saved: 'MCP 工具可见性已保存',
  loadFailed: '加载 MCP 工具设置失败',
  inheritedHint: '当前跟随部署默认配置。',
  customHint: '已启用你的自定义允许清单。',
  toolsCount: '{{total}} 个工具中 {{count}} 个可见',
  followDefault: '使用部署默认',
  customize: '自定义',
  selectAll: '全选',
  hideAll: '全部隐藏',
  save: '保存',
  deploymentDefaultTools: '部署默认：{{tools}}',
  noDefault: '部署默认：全部工具',
  emptyTools: '当前没有已注册的 MCP 工具。',
} as const

export default mcpTools
