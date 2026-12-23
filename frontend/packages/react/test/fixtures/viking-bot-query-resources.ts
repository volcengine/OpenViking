import type { VikingBotReference } from '../../src/components/viking-bot/capabilities.js';

export const multipleReferences: VikingBotReference[] = [
  {
    type: 'directory',
    uri: 'viking://user/default/sessions',
    name: 'sessions',
  },
  {
    type: 'file',
    uri: 'viking://resources/reports/2026/december/weekly-report.md',
    name: 'weekly-report.md',
  },
  {
    type: 'directory',
    uri: 'viking://resources/team-experiences',
    name: 'team-experiences',
  },
];

const directories: Record<string, string[]> = {
  'viking://': ['viking://user', 'viking://resources'],
  'viking://user': ['viking://user/default'],
  'viking://user/default': ['viking://user/default/sessions'],
  'viking://user/default/sessions': [
    'viking://user/default/sessions/week-49',
    'viking://user/default/sessions/week-48',
  ],
  'viking://user/default/sessions/week-49': [
    'viking://user/default/sessions/week-49/messages.jsonl',
  ],
  'viking://user/default/sessions/week-48': [
    'viking://user/default/sessions/week-48/messages.jsonl',
  ],
  'viking://resources': [
    'viking://resources/a`b.md',
    'viking://resources/reports',
    'viking://resources/team-experiences',
  ],
  'viking://resources/reports': ['viking://resources/reports/2026'],
  'viking://resources/reports/2026': [
    'viking://resources/reports/2026/december',
  ],
  'viking://resources/reports/2026/december': [multipleReferences[1]!.uri],
  'viking://resources/team-experiences': [
    'viking://resources/team-experiences/weekly-workflow.md',
  ],
};

const files: Record<string, string> = {
  'viking://resources/a`b.md': 'reference-preview-fixture',
  [multipleReferences[1]!.uri]:
    '# 周报模板\n\n## 本周完成\n\n- 整理本周会话中的工作记录。\n- 汇总已完成事项与待跟进问题。\n\n## 下周计划\n\n- 每周五更新周报。\n- 保留任务来源和完成状态。',
  'viking://resources/team-experiences/weekly-workflow.md':
    '# 周报整理经验\n\n先读取本周会话，再按已完成事项、待跟进问题和下周计划整理。定时更新时保留原有记录。',
};
for (const week of ['49', '48']) {
  files[`viking://user/default/sessions/week-${week}/messages.jsonl`] = [
    {
      id: `week-${week}-user`,
      role: 'user',
      content: `整理第 ${week} 周工作记录`,
    },
    {
      id: `week-${week}-reply`,
      role: 'assistant',
      content: '已整理本周完成事项、待跟进问题和下周计划。',
    },
  ]
    .map((message) => JSON.stringify(message))
    .join('\n');
}

const summaries: Record<string, string> = {
  [multipleReferences[0]!.uri]:
    '会话记录\n\n保存第 49 周和第 48 周的工作会话，可继续打开 messages.jsonl 查看原始记录。',
  [multipleReferences[2]!.uri]:
    '团队经验\n\n汇总团队共享的周报整理方法与工作流程。',
};

/** Native API fixtures let reference clicks use the same browser as both hosts. */
export async function resourceFetch(input: RequestInfo | URL) {
  const url = new URL(
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url,
    'https://query-preview.invalid',
  );
  const uri = (url.searchParams.get('uri') ?? '').replace(
    /^viking:\/\/~(?=\/|$)/,
    'viking://user/default',
  );
  const ok = (result: unknown) => Response.json({ status: 'ok', result });
  switch (url.pathname) {
    case '/api/v1/fs/ls':
      return ok(
        (directories[uri] ?? []).map((child) => ({
          uri: child,
          isDir: child in directories,
        })),
      );
    case '/api/v1/fs/stat':
      return ok({ uri, isDir: uri in directories });
    case '/api/v1/content/abstract':
    case '/api/v1/content/overview':
      return ok(summaries[uri] ?? '');
    case '/api/v1/content/read':
      return ok(files[uri] ?? '');
    case '/api/v1/content/download':
      return new Response(files[uri] ?? '', {
        headers: { 'content-type': 'text/plain;charset=utf-8' },
      });
    case '/api/v1/snapshot/log':
      return ok([]);
    case '/api/v1/snapshot/versions':
      return ok({ uri, versions: [], next_before_snapshot: null });
    default:
      return Response.json(
        {
          status: 'error',
          error: { code: 'NOT_FOUND', message: url.pathname },
        },
        { status: 404 },
      );
  }
}
