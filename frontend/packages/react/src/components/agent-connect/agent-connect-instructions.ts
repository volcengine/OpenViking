import { maskApiKeyForDisplay } from './agent-connect-mask.js';
import { resolveLocale } from '../../shared/locale.js';
import { resolveAgentConnectLabels } from './agent-connect-copy.js';
import contentZh from './content-zh.js';
import contentEn from './content-en.js';
import type { AgentConnectLocale } from './types.js';
import {
  getInstallerInstructions,
  getInstallerCommand,
  INSTALLER_HARNESSES,
} from './agent-connect-installer.js';

export const PRELAUNCH_BASE_URL =
  'https://shms8eb05es6du8q1aoq5.apigateway-cn-beijing.volceapi.com/openviking';

export const DEFAULT_BASE_URL =
  'https://api.vikingdb.cn-beijing.volces.com/openviking';

export function getAgentConnectContent(locale: AgentConnectLocale) {
  return resolveLocale<typeof contentEn | typeof contentZh>(
    { 'en-US': contentEn, 'zh-CN': contentZh },
    locale,
  );
}

/** 使用回调替换，密钥中的 $& 等字符也保持原值；不递归替换注入值。 */
export function getAgentConnectInstructions(
  id: keyof typeof contentZh,
  locale: AgentConnectLocale,
  apiKey: string,
  baseUrl: string,
  guideId?: string,
  isEnterprise = false,
) {
  const text = resolveAgentConnectLabels(locale);
  const content = getAgentConnectContent(locale)[id];
  const harness = INSTALLER_HARNESSES[id];
  const maskedKey = maskApiKeyForDisplay(apiKey);
  if (harness) {
    const instructions = (key: string) =>
      getInstallerInstructions(
        content.name,
        harness,
        locale,
        key,
        baseUrl,
        isEnterprise,
      );
    return {
      fixed: true,
      display: instructions(maskedKey),
      copy: instructions(apiKey),
      command: {
        display: getInstallerCommand(harness, locale, maskedKey, baseUrl),
        copy: getInstallerCommand(harness, locale, apiKey, baseUrl),
      },
    };
  }
  const guide = content.guides.find((item) => item.id === guideId);
  let template = guide?.markdown ?? content.markdown;
  if (id === 'hermes' && baseUrl.replace(/\/+$/, '') !== DEFAULT_BASE_URL) {
    // 自定义连接不要求开通云服务；保留后续 profile 与插件操作步骤。
    template = template.replace(
      /^[\s\S]*?(?=^## )/m,
      () => text.hermesCustomIntro,
    );
    template = template.replace(
      /^3\. (?:选择|Choose) \*\*(?:OpenViking Service \(VolcEngine Cloud\)|OpenViking Managed Service)\*\*(?:[。.]|[，,][^\r\n]*)[ \t]*$/m,
      () => text.hermesCustomStep,
    );
  }
  // Hermes/OpenClaw 的向导正文没有密钥占位符，补上当前调用方的凭据。
  if (!/\{\{OPENVIKING_API_KEY/.test(template)) {
    template +=
      '\n\nBase URL: {{OPENVIKING_BASE_URL}}\n\nAPI Key:\n\n{{OPENVIKING_API_KEY_BLOCK}}';
  }
  const pathBaseUrl = baseUrl.replace(/\/+$/, '');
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
