import { versionHistoryCopy } from './version-history-copy.js';
import { formatUtcOffsetLabel } from '../../client/compile-schedule.js';
import { i18next } from '../../i18n/instance.js';
import { localizedCopy } from '../../shared/localized-copy.js';

export const getPreviewWorkflowCopy = localizedCopy(() => {
  const timezone = formatUtcOffsetLabel();
  return {
    target: i18next.t('file_browser_preview_workflow_target', '目标目录'),
    configurationHint: i18next.t(
      'file_browser_preview_workflow_configuration_hint',
      '配置修改从后续任务开始生效，不影响正在运行的任务。更新时间按当前本地时区（{timezone}）显示，并按 UTC 保存。',
      { timezone },
    ),
    selectSources: i18next.t(
      'file_browser_preview_workflow_select_sources',
      '选择源目录',
    ),
    selectSkill: i18next.t(
      'file_browser_preview_workflow_select_skill',
      '选择编译 Skill',
    ),
    editSchedule: i18next.t(
      'file_browser_preview_workflow_edit_schedule',
      '修改更新策略',
    ),
    ...versionHistoryCopy(),
    importChoose: i18next.t(
      'file_browser_preview_workflow_import_choose',
      '选择文件',
    ),
    importDrop: i18next.t(
      'file_browser_preview_workflow_import_drop',
      '点击选择或拖入文件',
    ),
    importFormat: i18next.t(
      'file_browser_preview_workflow_import_format',
      '支持 .ovpack 格式',
    ),
    importInvalidFormat: i18next.t(
      'file_browser_preview_workflow_import_invalid_format',
      '请选择有效的 .ovpack 文件。',
    ),
    importWriteRequired: i18next.t(
      'file_browser_preview_workflow_import_write_required',
      '导入 .ovpack 需要目标目录的写入权限。',
    ),
    configure: i18next.t('file_browser_preview_workflow_configure', '编译配置'),
    configuration: i18next.t(
      'file_browser_preview_workflow_configuration',
      '编译配置',
    ),
    configurationEmpty: i18next.t(
      'file_browser_preview_workflow_configuration_empty',
      '当前用户下没有关联此目录的编译配置。',
    ),
    importFile: i18next.t(
      'file_browser_preview_workflow_import_file',
      '包文件',
    ),
    importHint: i18next.t(
      'file_browser_preview_workflow_import_hint',
      '选择 .ovpack 包，导入到当前目录。',
    ),
    importSubmit: i18next.t(
      'file_browser_preview_workflow_import_submit',
      '导入',
    ),
    imported: i18next.t('file_browser_preview_workflow_imported', '导入成功。'),
    saved: i18next.t('file_browser_preview_workflow_saved', '配置已保存。'),
    cancel: i18next.t('file_browser_preview_workflow_cancel', '取消'),
    save: i18next.t('file_browser_preview_workflow_save', '保存'),
    copyFailed: i18next.t(
      'file_browser_preview_workflow_copy_failed',
      '复制失败，请检查剪贴板权限后重试',
    ),
    sourcesRequired: i18next.t(
      'file_browser_preview_workflow_sources_required',
      '请至少填写一个来源目录',
    ),
    skillRequired: i18next.t(
      'file_browser_preview_workflow_skill_required',
      '请填写技能 URI',
    ),
    failureTitle: (action: string) =>
      i18next.t('file_browser_preview_workflow_failure_title', '{action}失败', {
        action,
      }),
    failed: i18next.t('file_browser_preview_workflow_failed', '操作失败。'),
    sources: i18next.t('file_browser_preview_workflow_sources', '源目录'),
    skill: i18next.t('file_browser_preview_workflow_skill', '编译 Skill'),
    instruction: i18next.t('file_browser_preview_workflow_instruction', '指令'),
    automatic: i18next.t('file_browser_preview_workflow_automatic', '自动更新'),
    schedule: i18next.t('file_browser_preview_workflow_schedule', '更新时间'),
    frequency: i18next.t('file_browser_preview_workflow_frequency', '更新频次'),
    selectWeekday: i18next.t(
      'file_browser_preview_workflow_select_weekday',
      '星期',
    ),
    weekdayRequired: i18next.t(
      'file_browser_preview_workflow_weekday_required',
      '请选择每周更新的日期',
    ),
    hour: i18next.t('file_browser_preview_workflow_hour', '小时'),
    minute: i18next.t('file_browser_preview_workflow_minute', '分钟'),
    timezone: i18next.t(
      'file_browser_preview_workflow_timezone',
      '按当前本地时区（{timezone}）填写，保存时转换为 UTC。',
      { timezone },
    ),
    noSchedule: i18next.t(
      'file_browser_preview_workflow_no_schedule',
      '不更新',
    ),
    daily: i18next.t('file_browser_preview_workflow_daily', '每日'),
    weekly: i18next.t('file_browser_preview_workflow_weekly', '每周'),
    weeklySchedule: (weekday: string) =>
      i18next.t(
        'file_browser_preview_workflow_weekly_schedule',
        '每{weekday}',
        {
          weekday: i18next.language?.startsWith('zh')
            ? weekday.replace(/^星期/, i18next.t('week', '周'))
            : weekday,
        },
      ),
    time: i18next.t(
      'file_browser_preview_workflow_time',
      '更新时间（{timezone}）',
      {
        timezone,
      },
    ),
    weekday: i18next.t('file_browser_preview_workflow_weekday', '更新日期'),
  };
});
