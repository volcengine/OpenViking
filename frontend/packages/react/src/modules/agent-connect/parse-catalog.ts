import {
  defaultAgentConnectIds,
  type AgentConnectCatalog,
  type AgentConnectCatalogItem,
  type AgentConnectIconAsset,
} from '../../components/agent-connect/catalog.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isInstallerTemplate(value: unknown): value is string {
  return isText(value) && value.split('{{command}}').length === 2;
}

function isInstallerCommand(value: unknown): value is string {
  if (!isText(value)) {
    return false;
  }
  // 占位符须在独立参数中，避免外层引号影响本地生成的转义。
  const literal = /^[a-zA-Z0-9_./:@%+=,-]+$/;
  const harness = /^\{\{harness\}\}(?:,[a-z0-9-]+)*$/;
  return (
    ['harness', 'baseUrl', 'apiKey'].every(
      (key) => value.split(`{{${key}}}`).length === 2,
    ) &&
    value.split(' | ').every((segment) => {
      const [command, ...args] = segment.split(' ');
      return (
        !!command &&
        literal.test(command) &&
        args.every(
          (arg) =>
            literal.test(arg) ||
            harness.test(arg) ||
            arg === '{{baseUrl}}' ||
            arg === '{{apiKey}}',
        )
      );
    })
  );
}

function hasUniqueIds(items: { id: string }[]) {
  return new Set(items.map(({ id }) => id)).size === items.length;
}

function isIcon(value: unknown): value is AgentConnectIconAsset {
  return (
    isRecord(value) &&
    typeof value.file === 'string' &&
    /^[a-z0-9-]+\.(?:svg|png|webp)$/.test(value.file) &&
    (value.monochrome === undefined || typeof value.monochrome === 'boolean')
  );
}

function isItem(value: unknown): value is AgentConnectCatalogItem {
  return (
    isRecord(value) &&
    isText(value.id) &&
    isText(value.name) &&
    isIcon(value.icon) &&
    (value.detailIcon === undefined || isIcon(value.detailIcon)) &&
    isText(value.description) &&
    typeof value.markdown === 'string' &&
    (value.installerHarness === undefined ||
      (typeof value.installerHarness === 'string' &&
        /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.installerHarness))) &&
    (value.installerInstructions === undefined ||
      (isRecord(value.installerInstructions) &&
        isInstallerTemplate(value.installerInstructions.personal) &&
        isInstallerTemplate(value.installerInstructions.enterprise))) &&
    Array.isArray(value.tags) &&
    value.tags.every(isText) &&
    (value.overseas === undefined ||
      value.overseas === 'default' ||
      value.overseas === 'optional') &&
    Array.isArray(value.guides) &&
    (value.installerHarness === undefined || value.guides.length === 0) &&
    value.guides.every(
      (guide) =>
        isRecord(guide) &&
        isText(guide.id) &&
        isText(guide.label) &&
        isText(guide.markdown),
    ) &&
    new Set(value.guides.map((guide: { id: string }) => guide.id)).size ===
      value.guides.length
  );
}

export function parseAgentConnectCatalog(value: unknown): AgentConnectCatalog {
  const labels = isRecord(value) ? value.labels : null;
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !isInstallerCommand(value.installerCommand) ||
    !isRecord(labels) ||
    !isInstallerTemplate(labels.installerInstructions) ||
    !isInstallerTemplate(labels.enterpriseInstallerInstructions) ||
    !Array.isArray(value.mainstream) ||
    !Array.isArray(value.custom) ||
    !value.mainstream.every(isItem) ||
    !value.custom.every(isItem) ||
    !value.mainstream.some(
      ({ id }) => id === defaultAgentConnectIds.mainstream,
    ) ||
    !value.custom.some(({ id }) => id === defaultAgentConnectIds.custom) ||
    !hasUniqueIds([...value.mainstream, ...value.custom])
  ) {
    throw new Error('Invalid Agent Connect catalog');
  }
  return {
    version: value.version,
    installerCommand: value.installerCommand,
    installerTemplates: {
      installerInstructions: labels.installerInstructions,
      enterpriseInstallerInstructions: labels.enterpriseInstallerInstructions,
    },
    mainstream: value.mainstream,
    custom: value.custom,
  };
}
