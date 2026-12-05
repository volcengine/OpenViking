import { formatCatalogLabel } from './catalog.js';

/** POSIX Shell 单引号参数；不展开变量、命令替换或通配符。 */
function shellArgument(value: string) {
  return `'${value.replace(/'/g, "'\"'\"'")}'`;
}

export function getInstallerCommand(
  template: string,
  harness: string,
  apiKey: string,
  baseUrl: string,
) {
  return formatCatalogLabel(template, {
    harness,
    baseUrl: shellArgument(baseUrl),
    apiKey: shellArgument(apiKey),
  });
}
