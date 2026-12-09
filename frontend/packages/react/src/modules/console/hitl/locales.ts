import { stepCopy } from './step-copy.js';
import { directoryPickerCopy } from './directory-picker-copy.js';
import { skillPickerCopy } from './skill-picker-copy.js';
import type { Locale } from '../../../shared/locale.js';
import { i18next } from '../../../i18n/instance.js';
import { localizedCopy } from '../../../shared/localized-copy.js';

import { resolveInteractionLabels } from '../../../components/viking-bot/interaction/labels.js';

export const hitlLabels = localizedCopy(() => ({
  empty: i18next.t('console_hitl_empty', '未填写'),
  confirmationTitle: (output?: string) =>
    output === 'wiki'
      ? i18next.t(
          'console_hitl_confirmation_title_wiki',
          '确认生成 Wiki 的全部信息',
        )
      : i18next.t('console_hitl_confirmation_title', '确认配置'),
  sourceCheckFailed: i18next.t(
    'console_hitl_source_check_failed',
    '无法确认来源目录。',
  ),
  skillCheckFailed: i18next.t(
    'console_hitl_skill_check_failed',
    '无法确认编译技能。',
  ),
  required: i18next.t('console_hitl_required', '请填写此项'),
  nameInvalid: i18next.t(
    'console_hitl_name_invalid',
    '空格会自动转换为下划线。名称可使用字母、数字、下划线和连字符，最多 64 个字符。包含汉字时最多 32 个字符。名称不能以连字符开头。',
  ),
  uriInvalid: i18next.t(
    'console_hitl_uri_invalid',
    '请输入以 viking:// 开头的 OpenViking URI',
  ),
  weekly: (weekday: string, time: string) =>
    i18next.t('console_hitl_weekly', '每{{weekday}} {{time}}', {
      weekday,
      time,
    }),
  daily: (time: string) =>
    i18next.t('console_hitl_daily', '每日 {{time}}', { time }),
  directory: i18next.t('console_hitl_directory', '目录'),
  sourceDirectoryPlaceholder: i18next.t(
    'console_hitl_source_directory_placeholder',
    '请选择目录',
  ),
  sourceUriHint: i18next.t(
    'console_hitl_source_uri_hint',
    '每行输入一个 Viking URI。',
  ),
  targetOverlap: i18next.t(
    'console_hitl_target_overlap',
    '输出目录不能与来源目录相同，也不能互相包含。',
  ),
  targetSkillNamespace: i18next.t(
    'console_hitl_target_skill_namespace',
    '请选择技能命名空间本身，请勿选择具体技能目录。',
  ),
  targetNamespaceRoot: i18next.t(
    'console_hitl_target_namespace_root',
    '请选择资源或记忆命名空间下的目录。',
  ),
  targetNotDirectory: i18next.t(
    'console_hitl_target_not_directory',
    '此路径已存在同名文件，请选择目录。',
  ),
  targetReadOnly: i18next.t(
    'console_hitl_target_read_only',
    '此目录不可写，请选择其他位置。',
  ),
  targetCheckFailed: i18next.t(
    'console_hitl_target_check_failed',
    '无法确认输出目录，请重试。',
  ),
  targetParentPermission: i18next.t(
    'console_hitl_target_parent_permission',
    '请选择具有编辑或管理权限的目录',
  ),
  targetDirectoryExists: i18next.t(
    'console_hitl_target_directory_exists',
    '同名目录已存在，请更换目录名称',
  ),
  ...skillPickerCopy(),
  ...directoryPickerCopy(),
  ...stepCopy(),
}));

export type CompileCardType = keyof ReturnType<typeof hitlLabels>['titles'];

export function compileInteractionLabels(
  _locale: Locale,
  index: number,
  total: number,
) {
  return {
    progress: (current: number, count: number) => `${current + 1}/${count}`,
    ...(index < total - 1 ? { submit: resolveInteractionLabels().next } : {}),
  };
}

export function compileCardTitle(
  cardType: string,
  fallback: string,
  output?: string,
) {
  const labels = hitlLabels();
  if (output === 'wiki' || output === 'markdown' || output === 'daily_report') {
    if (cardType === 'compile_source') return labels.sourceTitle(output);
    if (cardType === 'compile_target') return labels.targetTitle(output);
    if (cardType === 'compile_skill') return labels.skillTitle(output);
  }
  return labels.titles[cardType as CompileCardType] ?? fallback;
}
