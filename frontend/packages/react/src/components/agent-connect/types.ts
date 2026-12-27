import type { ComponentType, ReactNode } from 'react';
import type { RootAttributes } from '../../shared/root-attributes.js';

export type AgentConnectTabId = 'mainstream' | 'custom';

/** 接入目录中选中的 Agent。Selected agent from the catalog. */
export interface AgentConnectItem {
  id: string;
  name: string;
}

/** 自定义接入布局插槽参数。Slot props for customising the AgentConnect header and tab layout. */
export interface AgentConnectLayoutSlotProps {
  title: string;
  tabs: readonly { id: AgentConnectTabId; label: string }[];
  activeKey: AgentConnectTabId;
  onActiveChange: (tabId: AgentConnectTabId) => void;
  children: ReactNode;
}

/** 从官方文档站加载接入目录。Loads the catalog from the official docs. */
export interface AgentConnectProps extends RootAttributes {
  /** 调用方提供的密钥；展示脱敏，复制保留原值。Host API key. */
  apiKey: string;
  /** 受控页签；默认 mainstream。Controlled tab; defaults to mainstream. */
  activeKey?: AgentConnectTabId;
  /** 页签切换通知。Tab selection notification. */
  onActiveChange?: (tabId: AgentConnectTabId) => void;
  /** 受控 Agent；各页签默认 codex、mcp。Controlled agent; defaults to codex or mcp by tab. */
  selectedKey?: string;
  /** 返回目录条目的 id 和 name。Reports the catalog item's id and name. */
  onSelectionChange?: (key: string, item: AgentConnectItem) => void;
  /** 服务地址，默认 OpenViking 云服务。Optional service endpoint. */
  baseUrl?: string;
  /** 企业版数据库使用团队接入安装文案，默认 false。Use team onboarding for enterprise databases. */
  enterprise?: boolean;
  /** 宿主提供的用户协议链接；未传时不显示协议引用。Host agreement URL. */
  agreementUrl?: string;
  /** 是否对适用条目显示「境外」标签，默认 false。Whether to show the overseas tag on eligible agents; defaults to false. */
  showOverseasTag?: boolean;
  /** 具名插槽，支持宿主扩展顶栏页签。Named slots for extending the header layout. */
  slots?: { layout?: ComponentType<AgentConnectLayoutSlotProps> };
  /** 复制成功后通知宿主，不传递正文或凭证。Reports success without exposing the copied content. */
  onCopy?: () => void;
}
