import type { HTMLAttributes } from 'react';

export type AgentConnectTabId = 'mainstream' | 'custom';

/** 接入目录中选中的 Agent。Selected agent from the catalog. */
export interface AgentConnectItem {
  id: string;
  name: string;
}

/** 从官方文档站加载接入目录。Loads the catalog from the official docs. */
export interface AgentConnectProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  'children' | 'onSelect' | 'onCopy'
> {
  /** 调用方提供的密钥；展示脱敏，复制保留原值。Host API key. */
  apiKey: string;
  /** 服务地址，默认 OpenViking 云服务。Optional service endpoint. */
  baseUrl?: string;
  /** 预发布环境使用统一接入地址，优先于 baseUrl。Use the prelaunch endpoint instead of baseUrl. */
  isPrelaunch?: boolean;
  /** 企业版数据库使用团队接入安装文案，默认 false。Use team onboarding for enterprise databases. */
  isEnterprise?: boolean;
  /** 宿主提供的用户协议链接；未传时不显示协议引用。Host agreement URL. */
  agreementUrl?: string;
  /**
   * 默认标记 Codex 和 Claude Code；true 标记全部适用条目，false 隐藏标签。
   * Defaults to Codex and Claude Code. Use true for all applicable agents or false to hide the tag.
   */
  showOverseasTag?: boolean;
  /** 受控页签；默认 mainstream。Controlled tab; defaults to mainstream. */
  activeTabId?: AgentConnectTabId;
  /** 受控 Agent；各页签默认 codex、mcp。Controlled agent; defaults to codex or mcp by tab. */
  selectedId?: string;
  /** 页签切换通知。Tab selection notification. */
  onTabChange?: (tabId: AgentConnectTabId) => void;
  /** 返回目录条目的 id 和 name。Reports the catalog item's id and name. */
  onSelect?: (item: AgentConnectItem) => void;
  /** 复制成功后返回代码块或完整正文。Reports copied block or full-guide text. */
  onCopy?: (text: string) => void;
}
