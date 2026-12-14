// Physical directory layout matches site navigation 1:1.
// This manifest owns grouping and display order; article labels come from Markdown H1.
// Top navigation, sidebars, breadcrumbs, the homepage and llms.txt share this structure.
export type Locale = 'en' | 'zh'
export type DocPage = { path: string; en?: string; zh?: string }
export type DocGroup = { en: string; zh: string; pages: DocPage[] }
export type DocSection = {
  id: string; en: string; zh: string; enNote: string; zhNote: string
  entry: string; aliases: string[]; groups: DocGroup[]
}
const p = (path: string): DocPage => ({ path })
const g = (en: string, zh: string, pages: DocPage[]): DocGroup => ({ en, zh, pages })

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
        p('getting-started/cli-and-studio'),
        p('getting-started/agent-onboarding')
      ])
    ]
  },
  {
    id: 'concepts', en: 'Concepts', zh: '核心概念',
    enNote: 'Understand the context model, processing pipeline, reliability and governance.',
    zhNote: '理解上下文模型、处理与检索流程、可靠性及权限模型。',
    entry: 'concepts/architecture', aliases: [],
    groups: [
      g('Core model', '基础模型', [
        p('concepts/architecture'),
        p('concepts/context-model'),
        p('concepts/viking-uri')
      ]),
      g('Processing and reliability', '处理流程与可靠性', [
        p('concepts/extraction-and-retrieval'),
        p('concepts/sessions-and-memory'),
        p('concepts/reliability')
      ]),
      g('Governance and security', '租户与安全', [
        p('concepts/multi-tenant-and-access'),
        p('concepts/security-and-privacy')
      ])
    ]
  },
  {
    id: 'agents', en: 'Agents', zh: 'Agent 生态',
    enNote: 'Connect coding agents, frameworks, MCP clients, Gateway, VikingBot, and SuperAgent.',
    zhNote: '接入编程 Agent、框架、MCP 客户端、OpenViking 网关、VikingBot 与 SuperAgent。',
    entry: 'agents/overview', aliases: ['agent-integrations', 'gateway', 'superagent'],
    groups: [
      g('Agent integrations', 'Agent 接入', [
        p('agents/overview'),
        p('agents/coding-agents'),
        p('agents/frameworks'),
        p('agents/mcp'),
        p('agents/log-ingestion'),
        p('agents/plugin-development')
      ]),
      g('OpenViking Gateway', 'OpenViking 网关', [
        p('agents/gateway/overview'),
        p('agents/gateway/connect-clients'),
        p('agents/gateway/studio-management'),
        p('agents/gateway/operations')
      ]),
      g('SuperAgent', 'SuperAgent', [
        p('agents/superagent/overview'),
        p('agents/superagent/install'),
        p('agents/superagent/channels'),
        p('agents/superagent/groups-and-boundaries'),
        p('agents/superagent/memory'),
        p('agents/superagent/timers-meetings-email'),
        p('agents/superagent/operations')
      ]),
      g('SuperAgent design', 'SuperAgent 设计与实现', [
        p('agents/superagent/deepseek-comparison'),
        p('agents/superagent/memory-continuity'),
        p('agents/superagent/freshness-and-decisions'),
        p('agents/superagent/router-and-workers'),
        p('agents/superagent/message-gating'),
        p('agents/superagent/prompts-and-cache')
      ]),
      g('VikingBot', 'VikingBot', [
        p('agents/vikingbot')
      ])
    ]
  },
  {
    id: 'guides', en: 'Guides', zh: '使用指南',
    enNote: 'Manage resources, retrieval, sessions, memory, skills, compilation, and snapshots.',
    zhNote: '使用资源管理、检索、会话记忆、技能、上下文编译与版本迁移等核心能力。',
    entry: 'guides/resources', aliases: ['build', 'context-compilation'],
    groups: [
      g('Core features', '核心能力', [
        p('guides/resources'),
        p('guides/retrieval'),
        p('guides/memory-and-sessions'),
        p('guides/skills'),
        p('guides/context-compilation'),
        p('guides/snapshots'),
        p('guides/ovpack'),
        p('guides/live-context'),
        p('guides/rules'),
        p('guides/prompts')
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
      g('Security and access', '安全与权限', [
        p('operate/security/authentication'),
        p('operate/security/access-control'),
        p('operate/security/oauth'),
        p('operate/security/encryption-and-proxy')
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
    enNote: 'Look up HTTP API contracts, CLI commands and configuration fields.',
    zhNote: '查询 HTTP API 契约、CLI 命令和配置字段。',
    entry: 'reference/api/overview', aliases: ['api', 'cli', 'configuration'],
    groups: [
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
        p('reference/api/privacy'),
        p('reference/api/system-and-ops'),
        p('reference/api/gateway'),
        p('reference/api/agents-and-bot')
      ]),
      g('CLI reference', 'CLI 参考', [
        p('reference/cli/ov'),
        p('reference/cli/openviking-server'),
        p('reference/cli/cli-config')
      ]),
      g('Configuration', '配置参考', [
        p('reference/config/server'),
        p('reference/config/client'),
        p('reference/config/gateway')
      ])
    ]
  }
]

// Standalone pages published outside the 5 main learning sections (linked from footer / homepage).
export const standalonePages = ['about-us'] as const

export function sectionForPage(relativePath: string): DocSection | undefined {
  const path = relativePath.replace(/^(en|zh)\//, '').replace(/\.md$/, '')
  return sections.find(section => section.groups.some(group => group.pages.some(page => page.path === path)))
}
