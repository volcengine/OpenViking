import { i18next } from '../../../i18n/instance.js';
import { localizedCopy } from '../../../shared/localized-copy.js';

export const getBuiltInLabels = localizedCopy(() => ({
  directoryTarget: i18next.t(
    'viking_bot_interaction_directory_target',
    '输出目录',
  ),
  directorySelected: i18next.t(
    'viking_bot_interaction_directory_selected',
    '已选目标：',
  ),
  directorySearch: i18next.t(
    'viking_bot_interaction_directory_search',
    '目录名称',
  ),
  directoryEmpty: i18next.t(
    'viking_bot_interaction_directory_empty',
    '暂无搜索结果',
  ),
  directoryPermissionChecking: i18next.t(
    'viking_bot_interaction_directory_permission_checking',
    '正在读取目录权限',
  ),
  directoryPermissionWritable: i18next.t(
    'viking_bot_interaction_directory_permission_writable',
    '此目录可写，提交时将再次校验',
  ),
  directoryPermissionHint: i18next.t(
    'viking_bot_interaction_directory_permission_hint',
    '请选择具有写入权限的目录；新建子目录需要编辑或管理权限',
  ),
  directoryNotWritable: i18next.t(
    'viking_bot_interaction_directory_not_writable',
    '此目录不可写，请选择其他目录',
  ),
  directoryUnavailable: i18next.t(
    'viking_bot_interaction_directory_unavailable',
    '请选择一个已有目录',
  ),
  directoryCheckFailed: i18next.t(
    'viking_bot_interaction_directory_check_failed',
    '无法确认目录及写入权限，请重试或选择其他目录',
  ),
  directoryCreate: i18next.t(
    'viking_bot_interaction_directory_create',
    '新建子目录',
  ),
  directoryCreateTitle: i18next.t(
    'viking_bot_interaction_directory_create_title',
    '子目录',
  ),
  directoryName: i18next.t('viking_bot_interaction_directory_name', '目录名称'),
  directoryNameHint: i18next.t(
    'viking_bot_interaction_directory_name_hint',
    '在上述目录内创建一个直属目录；请填写名称，不填完整路径',
  ),
  directoryNameInvalid: i18next.t(
    'viking_bot_interaction_directory_name_invalid',
    '请输入单个目录名称，不能包含路径分隔符、URL 保留字符或首尾空格',
  ),
  directoryCreateConfirm: i18next.t(
    'viking_bot_interaction_directory_create_confirm',
    '创建并选择',
  ),
  directoryCreateFailed: i18next.t(
    'viking_bot_interaction_directory_create_failed',
    '无法创建目录，请确认目录权限后重试',
  ),
  directoryRetry: i18next.t('viking_bot_interaction_directory_retry', '重试'),
  directoryLoadFailed: i18next.t(
    'viking_bot_interaction_directory_load_failed',
    '目录加载失败',
  ),
  directoryParent: (uri: string) =>
    i18next.t('viking_bot_interaction_directory_parent', '父目录：{{uri}}', {
      uri,
    }),
  directoryPickerTitle: i18next.t(
    'viking_bot_interaction_directory_picker_title',
    '选择保存目录',
  ),
  directoryPickerConfirm: i18next.t(
    'viking_bot_interaction_directory_picker_confirm',
    '选择此目录',
  ),
  directoryPickerHint: i18next.t(
    'viking_bot_interaction_directory_picker_hint',
    '请选择一个目录',
  ),
  next: i18next.t('viking_bot_interaction_next', '下一步'),
  previous: i18next.t('viking_bot_interaction_previous', '上一步'),
  answer: i18next.t('viking_bot_interaction_answer', '答案'),
  title: i18next.t('viking_bot_interaction_title', '待确认'),
  submit: i18next.t('viking_bot_interaction_submit', '提交'),
  cancel: i18next.t('viking_bot_interaction_cancel', '取消'),
  other: i18next.t('viking_bot_interaction_other', '其他'),
  submitFailed: i18next.t(
    'viking_bot_interaction_submit_failed',
    '提交失败，请重试',
  ),
  invalidAnswer: i18next.t(
    'viking_bot_interaction_invalid_answer',
    '请选择有效选项后提交',
  ),
  submitted: i18next.t('viking_bot_interaction_submitted', '已提交'),
  cancelled: i18next.t('viking_bot_interaction_cancelled', '已取消'),
  progress: (index: number, total: number) => `${index + 1} / ${total}`,
  scheduleNone: i18next.t('viking_bot_interaction_schedule_none', '不更新'),
  scheduleDaily: i18next.t('viking_bot_interaction_schedule_daily', '每日'),
  scheduleWeekly: i18next.t('viking_bot_interaction_schedule_weekly', '每周'),
  scheduleTime: i18next.t('viking_bot_interaction_schedule_time', '更新时间'),
  scheduleWeekday: i18next.t(
    'viking_bot_interaction_schedule_weekday',
    '更新日期',
  ),
  scheduleFrequency: i18next.t(
    'viking_bot_interaction_schedule_frequency',
    '更新频次',
  ),
  scheduleHour: i18next.t('viking_bot_interaction_schedule_hour', '小时'),
  scheduleMinute: i18next.t('viking_bot_interaction_schedule_minute', '分钟'),
  required: i18next.t('viking_bot_interaction_required', '请完成当前问题'),
  timeInvalid: i18next.t(
    'viking_bot_interaction_time_invalid',
    '请输入有效时间，格式为 HH:mm（00:00–23:59）',
  ),
  weekdayRequired: i18next.t(
    'viking_bot_interaction_weekday_required',
    '请选择每周更新的日期',
  ),
  weekdays: [
    i18next.t('viking_bot_interaction_weekdays_1', '周一'),
    i18next.t('viking_bot_interaction_weekdays_2', '周二'),
    i18next.t('viking_bot_interaction_weekdays_3', '周三'),
    i18next.t('viking_bot_interaction_weekdays_4', '周四'),
    i18next.t('viking_bot_interaction_weekdays_5', '周五'),
    i18next.t('viking_bot_interaction_weekdays_6', '周六'),
    i18next.t('viking_bot_interaction_weekdays_7', '周日'),
  ],
}));
