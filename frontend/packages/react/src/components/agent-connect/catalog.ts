export const agentConnectAssetsUrl = 'https://docs.openviking.net/agents/';

export const defaultAgentConnectIds = {
  mainstream: 'codex',
  custom: 'mcp',
} as const;

export interface AgentConnectInstructionTemplates {
  installerInstructions: string;
  enterpriseInstallerInstructions: string;
}

export interface AgentConnectGuide {
  id: string;
  label: string;
  markdown: string;
}

export interface AgentConnectIconAsset {
  file: string;
  monochrome?: boolean;
}

export interface AgentConnectCatalogItem {
  id: string;
  name: string;
  icon: AgentConnectIconAsset;
  detailIcon?: AgentConnectIconAsset;
  description: string;
  tags: string[];
  markdown: string;
  guides: AgentConnectGuide[];
  overseas?: 'default' | 'optional';
  installerHarness?: string;
  installerInstructions?: { personal: string; enterprise: string };
}

export interface AgentConnectCatalog {
  version: 1;
  installerCommand: string;
  installerTemplates: AgentConnectInstructionTemplates;
  mainstream: AgentConnectCatalogItem[];
  custom: AgentConnectCatalogItem[];
}

export type AgentConnectCatalogState =
  | { status: 'loading' | 'failed' }
  | { status: 'ready'; catalog: AgentConnectCatalog };

export function formatCatalogLabel(
  template: string,
  values: Record<string, string>,
) {
  return template.replace(/\{\{(\w+)\}\}/g, (token, name: string) =>
    Object.hasOwn(values, name) ? values[name]! : token,
  );
}
