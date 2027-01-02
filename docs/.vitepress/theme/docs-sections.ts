// Physical directory layout matches site navigation 1:1.
// This manifest owns grouping and display order; article labels come from Markdown H1.
// Keep H1s short enough for one sidebar line: about 27 Latin or 14 Chinese characters.
// Top navigation, sidebars, breadcrumbs, the homepage and llms.txt share this structure.
export type Locale = 'en' | 'zh'
export type DocPage = { path: string; reference?: boolean; en?: string; zh?: string }
export type DocGroup = { en: string; zh: string; pages: DocPage[]; collapsed?: boolean }
export type DocSection = {
  id: string; en: string; zh: string; enNote: string; zhNote: string
  entry: string; aliases: string[]; groups: DocGroup[]
}
const p = (path: string): DocPage => ({ path })
const reference = (path: string, en: string, zh: string): DocPage => ({ path, reference: true, en, zh })
const g = (en: string, zh: string, pages: DocPage[], collapsed?: boolean): DocGroup => ({ en, zh, pages, ...(collapsed ? { collapsed } : {}) })

export const sections: DocSection[] = [
  {
    id: 'getting-started', en: 'Quickstart', zh: '开始使用',
    enNote: 'Get a first result with OpenViking, then pick how to connect.',
    zhNote: '跑通第一个检索与记忆示例，再选择接入方式。',
    entry: 'getting-started/quickstart', aliases: [],
    groups: [
      g('Start', '快速上手', [
        p('getting-started/overview'),
        p('getting-started/quickstart'),
        p('getting-started/cli'),
        p('getting-started/studio'),
        reference('agents/overview', 'Agent integration', 'Agent 接入')
      ])
    ]
  },
  {
    id: 'concepts', en: 'Concepts', zh: '核心概念',
    enNote: 'Understand the system architecture, context model, extraction and retrieval, and tenancy.',
    zhNote: '理解系统架构、上下文模型、上下文提取与检索机制，以及多租户与安全模型。',
    entry: 'concepts/architecture', aliases: [],
    groups: [
      g('Architecture', '系统架构', [
        p('concepts/architecture'),
        p('concepts/reliability')
      ]),
      g('Context model', '上下文模型', [
        p('concepts/context-model'),
        p('concepts/viking-uri')
      ]),
      g('Extraction and retrieval', '提取与检索', [
        p('concepts/extraction'),
        p('concepts/retrieval')
      ]),
      g('Tenancy and security', '租户与安全', [
        p('concepts/multi-tenant-and-access'),
        p('concepts/security-and-privacy')
      ])
    ]
  },
  {
    id: 'features', en: 'Features', zh: '核心功能',
    enNote: 'Explore context types, filesystem, retrieval, compilation, tenancy, access control, and privacy.',
    zhNote: '深入了解五类上下文、文件系统、检索、上下文编译、多租户权限与隐私管理等核心功能。',
    entry: 'features/resources', aliases: ['guides', 'build', 'context-compilation'],
    groups: [
      g('Context types', '上下文类型', [
        p('features/resources'),
        p('features/memory-and-sessions'),
        p('features/skills'),
        p('features/live-context'),
        p('features/rules')
      ]),
      g('Filesystem and data', '文件系统与数据', [
        p('features/filesystem'),
        p('features/snapshots'),
        p('features/ovpack')
      ]),
      g('Retrieval', '检索', [
        p('features/retrieval'),
        p('features/keyword-and-pattern-search'),
        p('features/context-assembly')
      ]),
      g('Context compilation', '上下文编译', [
        p('features/context-compilation'),
        p('features/compile-workflows'),
        p('features/team-experiences'),
        p('features/memory-consolidation')
      ]),
      g('Multimodal Understanding', '多模态内容理解', [
        p('features/understanding-api')
      ]),
      g('Tenancy, access, and privacy', '多租户、权限与隐私', [
        p('features/tenancy-and-peers'),
        p('features/access-control'),
        p('features/views'),
        p('features/privacy')
      ]),
      g('Templates', '模板自定义', [
        p('features/prompts')
      ])
    ]
  },
  {
    id: 'agents', en: 'Agents', zh: 'Agent 生态',
    enNote: 'Connect coding tools, agent frameworks, MCP clients, and the OpenViking Context API.',
    zhNote: '接入编程工具、Agent 框架、MCP 客户端与 OpenViking 上下文 API。',
    entry: 'agents/overview', aliases: ['agent-integrations', 'gateway'],
    groups: [
      g('Agent integrations', 'Agent 接入', [
        p('agents/overview'),
        p('agents/onboarding'),
        p('agents/openviking-desktop'),
        p('agents/mcp'),
        p('agents/log-ingestion'),
        p('agents/plugin-development')
      ]),
      g('Coding tools', '编程工具', [
        p('agents/claude-code'),
        p('agents/codex'),
        p('agents/cursor'),
        p('agents/trae'),
        p('agents/codebuddy'),
        p('agents/qoder'),
        p('agents/copilot'),
        p('agents/zcode'),
        p('agents/kimicode'),
        p('agents/antigravity'),
        p('agents/mcode'),
        p('agents/opencode'),
        p('agents/dsh')
      ]),
      g('Agents and frameworks', 'Agent 与框架', [
        p('agents/openclaw'),
        p('agents/hermes'),
        p('agents/qwenpaw'),
        p('agents/pi'),
        p('agents/langchain-langgraph'),
        p('agents/community-plugins')
      ]),
      g('OpenViking Context API', 'OpenViking 上下文 API', [
        p('agents/gateway/overview'),
        p('agents/gateway/connect-clients'),
        p('agents/gateway/studio-management'),
        p('agents/gateway/operations'),
        reference('reference/config/gateway', 'Gateway configuration', '网关配置参考')
      ])
    ]
  },
  {
    id: 'superagent', en: 'SuperAgent', zh: 'SuperAgent',
    enNote: 'A team agent on your own machine that remembers what the team said and knows when to speak, plus the built-in VikingBot.',
    zhNote: '跑在你自己机器上的团队 Agent：记得住团队的事，也懂得何时开口。另含内置的 VikingBot。',
    entry: 'superagent/overview', aliases: [],
    groups: [
      g('SuperAgent', 'SuperAgent', [
        p('superagent/overview'),
        p('superagent/install'),
        p('superagent/channels'),
        p('superagent/lark-permissions'),
        p('superagent/groups-and-boundaries'),
        p('superagent/memory'),
        p('superagent/timers-meetings-email'),
        p('superagent/operations')
      ]),
      g('Design and implementation', '设计与实现', [
        p('superagent/deepseek-comparison'),
        p('superagent/memory-continuity'),
        p('superagent/freshness-and-decisions'),
        p('superagent/router-and-workers'),
        p('superagent/message-gating'),
        p('superagent/prompts-and-cache')
      ]),
      g('VikingBot', 'VikingBot', [
        p('superagent/vikingbot')
      ])
    ]
  },
  {
    id: 'operate', en: 'Operate', zh: '部署运维',
    enNote: 'Deploy services, manage access, tune storage, monitor, and upgrade.',
    zhNote: '服务端部署、认证权限、存储后端、可观测性与版本升级。',
    entry: 'operate/deployment/self-hosted', aliases: ['faq'],
    groups: [
      g('Deployment and upgrades', '部署与升级', [
        p('operate/deployment/self-hosted'),
        p('operate/deployment/private-deployment'),
        p('operate/deployment/cloud-providers'),
        p('operate/deployment/upgrade')
      ]),
      g('Security and authentication', '安全与认证', [
        p('operate/security/authentication'),
        p('operate/security/oauth'),
        p('operate/security/encryption-and-proxy'),
        reference('features/tenancy-and-peers', 'Tenants, users, and peers', '租户、用户与 Peer 隔离'),
        reference('features/access-control', 'Access control', '访问控制与知识共享')
      ]),
      g('Storage and backup', '存储与备份', [
        p('operate/storage/vector-backends'),
        p('operate/storage/storage-and-cache'),
        p('operate/storage/backup-and-restore')
      ]),
      g('Observability and FAQ', '可观测与排障', [
        p('operate/observability/monitoring'),
        p('operate/observability/faq')
      ])
    ]
  },
  {
    id: 'reference', en: 'Reference', zh: '参考手册',
    enNote: 'Look up configuration fields, CLI commands, and HTTP API contracts.',
    zhNote: '查询配置字段、CLI 命令与 HTTP API 契约。',
    entry: 'reference/config/server', aliases: ['api', 'cli', 'configuration'],
    groups: [
      g('Configuration', '配置参考', [
        p('reference/config/server'),
        p('reference/config/client'),
        p('reference/config/gateway')
      ]),
      g('CLI reference', 'CLI 参考', [
        p('reference/cli/ov'),
        p('reference/cli/openviking-server'),
        p('reference/cli/cli-config')
      ]),
      g('HTTP API and SDKs', 'HTTP API 与 SDK', [
        p('reference/api/overview'),
        p('reference/api/resources'),
        p('reference/api/content'),
        p('reference/api/filesystem'),
        p('reference/api/retrieval'),
        p('reference/api/sessions'),
        p('reference/api/memory'),
        p('reference/api/skills'),
        p('reference/api/live-context-and-mcp'),
        p('reference/api/rules'),
        p('reference/api/snapshots'),
        p('reference/api/ovpack'),
        p('reference/api/admin'),
        p('reference/api/acl'),
        p('reference/api/views'),
        p('reference/api/privacy'),
        p('reference/api/system-and-ops'),
        p('reference/api/gateway'),
        p('reference/api/agents-and-bot')
      ])
    ]
  }
]

// Standalone pages published outside the main learning sections (linked from navbar / footer / homepage).
export const standalonePages = ['about-us'] as const

export function sectionForPage(relativePath: string): DocSection | undefined {
  const path = relativePath.replace(/^(en|zh)\//, '').replace(/\.md$/, '')
  return sections.find(section => section.groups.some(group => group.pages.some(page => !page.reference && page.path === path)))
}
