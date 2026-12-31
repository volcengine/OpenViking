import { i18next } from '../../i18n/instance.js';
import { maskApiKeyForDisplay } from './agent-connect-mask.js';
import {
  formatCatalogLabel,
  type AgentConnectCatalogItem,
  type AgentConnectInstructionTemplates,
} from './catalog.js';
import { getInstallerCommand } from './agent-connect-installer.js';

export const DEFAULT_BASE_URL =
  'https://api.vikingdb.cn-beijing.volces.com/openviking';
export const BYTEPLUS_BASE_URL =
  'https://api.vikingdb.ap-southeast-1.bytepluses.com/openviking';
const MANAGED_BASE_URLS = [DEFAULT_BASE_URL, BYTEPLUS_BASE_URL];

/** 使用回调替换，密钥中的 $& 等字符也保持原值；不递归替换注入值。 */
export function getAgentConnectInstructions(
  content: AgentConnectCatalogItem,
  {
    installerTemplates,
    installerCommand,
    apiKey,
    baseUrl,
    guideId,
    isEnterprise,
  }: {
    installerTemplates: AgentConnectInstructionTemplates;
    installerCommand: string;
    apiKey: string;
    baseUrl: string;
    guideId?: string;
    isEnterprise: boolean;
  },
) {
  const { id, installerHarness: harness } = content;
  const maskedKey = maskApiKeyForDisplay(apiKey);
  if (harness) {
    const { name, installerInstructions } = content;
    const template = isEnterprise
      ? (installerInstructions?.enterprise ??
        installerTemplates.enterpriseInstallerInstructions)
      : (installerInstructions?.personal ??
        installerTemplates.installerInstructions);
    const command = {
      display: getInstallerCommand(
        installerCommand,
        harness,
        maskedKey,
        baseUrl,
      ),
      copy: getInstallerCommand(installerCommand, harness, apiKey, baseUrl),
    };
    const instructions = (value: string) =>
      formatCatalogLabel(template, { name, command: value });
    return {
      fixed: true,
      display: instructions(command.display),
      copy: instructions(command.copy),
      command,
    };
  }
  const guide = content.guides.find((item) => item.id === guideId);
  let template = guide?.markdown ?? content.markdown;
  const pathBaseUrl = baseUrl.replace(/\/+$/, '');
  if (id === 'hermes' && !MANAGED_BASE_URLS.includes(pathBaseUrl)) {
    // 自定义连接不要求开通云服务；保留后续 profile 与插件操作步骤。
    template = template.replace(
      /^[\s\S]*?(?=^## )/m,
      i18next.t(
        '#configure_custom_openviking_services_for_hermes__to_connect_to_the_openviking_s',
        '# 为 Hermes 配置自定义 OpenViking 服务\n\n连接调用方指定的 OpenViking 服务，使用以下步骤填写服务地址和 API Key。\n\n',
      ),
    );
    template = template.replace(
      /^3\. (?:选择|Choose) \*\*(?:OpenViking Service \(VolcEngine Cloud\)|OpenViking Managed Service)\*\*.*$/m,
      i18next.t(
        '3_select_**_custom_**_and_fill_in_{{openviking_base_url}}_for_the_service_addres',
        '3. 选择 **Custom**，服务地址填写 {OPENVIKING_BASE_URL}。',
        { OPENVIKING_BASE_URL: '{{OPENVIKING_BASE_URL}}' },
      ),
    );
    template = template.replace(
      /^4\. (?:BytePlus 用户|For BytePlus,)[\s\S]*?(?=^5\. )/m,
      () => '4. API Key:\n\n{{OPENVIKING_API_KEY_BLOCK}}\n\n',
    );
  }
  // Hermes/OpenClaw 的向导正文没有密钥占位符，补上当前调用方的凭据。
  if (!/\{\{OPENVIKING_API_KEY/.test(template)) {
    template +=
      '\n\nBase URL: {{OPENVIKING_BASE_URL}}\n\nAPI Key:\n\n{{OPENVIKING_API_KEY_BLOCK}}';
  }
  // 只解析占位符；真实密钥不参与 Markdown 或 HTML 解析。
  let keyToken = 'OV_API_KEY_TOKEN';
  while (
    [template, baseUrl, apiKey].some((value) => value.includes(keyToken))
  ) {
    keyToken += '_';
  }
  function hydrate(key: string) {
    return template.replace(
      /\{\{OPENVIKING_BASE_URL\}\}|\{\{OPENVIKING_API_KEY_BLOCK\}\}|\{\{OPENVIKING_API_KEY\}\}|<API_KEY>|https:\/\/api\.vikingdb\.cn-beijing\.volces\.com\/openviking/g,
      (token, offset: number) => {
        if (token === '{{OPENVIKING_API_KEY_BLOCK}}') {
          const value = id === 'deerflow' ? `OPENVIKING_API_KEY=${key}` : key;
          return `\`\`\`text\n${value}\n\`\`\``;
        }
        if (token.includes('API_KEY')) {
          return key;
        }
        // API 先赋值 url 再拼接路径；其余指南只在占位符后跟 / 时归一化。
        return id === 'api' || template[offset + token.length] === '/'
          ? pathBaseUrl
          : baseUrl;
      },
    );
  }
  return {
    fixed: false,
    display: hydrate(maskedKey),
    copy: hydrate(apiKey),
    markdown: hydrate(keyToken),
    keyToken,
  };
}
