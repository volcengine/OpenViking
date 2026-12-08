// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { parseArgs } from 'node:util';
import { language, t } from './i18n.mjs';
import { chooseInstance, loadInstances } from './instances.mjs';

function help() {
  return t('用法：ovsa usage [实例] [--json]\n省略实例名时查询默认实例。\n',
    'Usage: ovsa usage [instance] [--json]\nOmit the name to query the default instance.\n');
}

function printUsage(report) {
  const format = new Intl.NumberFormat(language() === 'zh' ? 'zh-CN' : 'en').format;
  const identity = [report.instance, report.runtime, report.model].filter(Boolean);
  const lines = [`${t('实例', 'Instance')} ${identity.join(' · ')}`];
  if (!report.usage.some((entry) => entry.runtime === report.runtime)) {
    lines.push(t('当前运行时未接入用量统计。', 'Usage is not integrated for the current runtime.'));
  }
  for (const { runtime, status, totalTokens, primary, worker } of report.usage) {
    lines.push(`${t('本次启动用量', 'Usage since startup')} · ${runtime}`);
    if (totalTokens === null) {
      lines.push(t('  本次启动尚无可读取的用量记录。', '  No readable usage records since startup.'));
      continue;
    }
    const requests = format(primary.requests + worker.requests);
    const input = format(primary.input + worker.input);
    const cached = format(primary.cachedInput + worker.cachedInput);
    const output = format(primary.output + worker.output);
    lines.push(
      t(`  总计 ${format(totalTokens)} Token · ${requests} 次请求`, `  Total ${format(totalTokens)} tokens · ${requests} requests`),
      t(`  输入 ${input} · 其中命中缓存 ${cached} · 输出 ${output}`, `  Input ${input} · of which cached ${cached} · output ${output}`),
      `  ${t('主会话', 'Primary')} ${format(primary.input + primary.output)} · Worker ${format(worker.input + worker.output)}`,
    );
    if (status === 'partial') {
      lines.push(t('  部分记录暂不可读，已显示可读取的用量。', '  Partial coverage: only readable records are included.'));
    }
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

export async function usageCommand(args) {
  let parsed;
  try {
    parsed = parseArgs({
      args, allowPositionals: true,
      options: { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
    });
    if (parsed.positionals.length > 1) throw new Error();
  } catch {
    process.stderr.write(help());
    return 2;
  }
  if (parsed.values.help) {
    process.stdout.write(help());
    return 0;
  }

  const deployment = loadInstances();
  const requested = parsed.positionals[0] ?? deployment?.defaultInstance;
  const { id, port } = await chooseInstance({ deployment, requested });

  let response;
  try {
    response = await fetch(`http://127.0.0.1:${port}/api/usage`, {
      redirect: 'error', signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new Error(t(`无法连接本机实例 ${id}`, `Cannot reach local instance ${id}`));
  }
  if (response.status === 404) {
    throw new Error(t(`实例 ${id} 的守护进程尚未提供用量查询。`, `The daemon for ${id} does not provide a usage endpoint.`));
  }
  if (!response.ok) {
    throw new Error(t(`查询实例 ${id} 的用量失败（HTTP ${response.status}）。`,
      `Could not read usage for ${id} (HTTP ${response.status}).`));
  }
  const { runtime, model, usage } = await response.json();
  const report = { instance: id, runtime, model, usage };
  if (parsed.values.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else printUsage(report);
  return 0;
}
