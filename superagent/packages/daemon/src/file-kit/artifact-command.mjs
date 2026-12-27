// SPDX-License-Identifier: AGPL-3.0
import { fileURLToPath } from 'node:url';

export function artifactHint(prompt) {
  if (!/\.(?:docx|xlsx|pptx|pdf|html|png|svg|jpe?g)\b|\b(?:word|excel|pdf|powerpoint|spreadsheet|slides|presentation|ppt|html|docx|xlsx|pptx)\b|文档|表格|工作簿|演示文稿|幻灯片|图表|折线图|柱状图|制作文件|生成文件|发我文件|图片|网页/iu.test(prompt)) return '';
  const win = process.platform === 'win32';
  const quote = s => "'" + s.replaceAll("'", win ? "''" : "'\\''") + "'";
  const cli = fileURLToPath(new URL('./artifacts.mjs', import.meta.url));
  const command = (win ? '& ' : '') + quote(process.execPath) + ' ' + quote(cli);
  return `For authorized file tasks, honor explicit user files, layouts and applicable skill instructions first. Use the bundled file tool when suitable: ${command} --help (or replace --help with a local JSON filename). Work only on authorized copies in the task directory, never discover personal templates or overwrite originals. Choose fields and language from the request. Batch related jobs, verify outputs before reporting. Offline rendering needs a prepared browser; never provision it without permission.`;
}
