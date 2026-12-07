import { i18next } from '../../i18n/instance.js';
import { localizedCopy } from '../../shared/localized-copy.js';

export const getBuiltInLabels = localizedCopy(() => ({
  quoteArguments: i18next.t(
    'command_console_quote_arguments',
    '路径或文案含空格时，用引号包住整个值，例如 "release notes"。',
  ),
  placeholder: i18next.t(
    'command_console_placeholder',
    '>_ 输入 CLI 命令，如 ov find OpenViking',
  ),
  unavailableMessage: i18next.t(
    'command_console_unavailable_message',
    '当前无法执行命令。',
  ),
  send: i18next.t('command_console_send', '发送'),
  allCommands: i18next.t('command_console_all_commands', '全部指令'),
  historyCommands: i18next.t('command_console_history_commands', '历史指令'),
  suggestions: i18next.t('command_console_suggestions', '命令建议'),
  noSuggestions: i18next.t('command_console_no_suggestions', '没有匹配的命令'),
  cancelled: i18next.t('command_console_cancelled', '已取消'),
  pending: i18next.t('command_console_pending', '执行中'),
  success: i18next.t('command_console_success', '执行成功'),
  error: i18next.t('command_console_error', '执行失败'),
  copy: i18next.t('command_console_copy', '复制'),
  copied: i18next.t('command_console_copied', '复制成功'),
  emptyTitle: i18next.t('command_console_empty_title', 'OpenViking CLI'),
  emptyDescription: i18next.t(
    'command_console_empty_description',
    'CLI 直接操作上下文',
  ),
  quickStart: i18next.t('command_console_quick_start', '快速体验：'),
  noResult: i18next.t('command_console_no_result', '暂无返回结果'),
  codeOutput: i18next.t('command_console_code_output', '命令输出'),
  justNow: i18next.t('command_console_just_now', '刚刚'),
  formatMinutesAgo: (minutes: number) =>
    i18next.t('command_console_format_minutes_ago', '{{minutes}} 分钟前', {
      minutes,
      count: minutes,
    }),
  formatHoursAgo: (hours: number) =>
    i18next.t('command_console_format_hours_ago', '{{hours}} 小时前', {
      hours,
      count: hours,
    }),
  availableCommands: i18next.t(
    'command_console_available_commands',
    '可用命令',
  ),
  helpHint: i18next.t('command_console_help_hint', '输入 / 可打开命令面板。'),
  parameters: i18next.t('command_console_parameters', '参数详情'),
  examples: i18next.t('command_console_examples', '快速体验'),
  noParameters: i18next.t('command_console_no_parameters', '此命令不需要参数'),
  loadMore: i18next.t('command_console_load_more', '加载更多'),
  resource: i18next.t('command_console_resource', '资源'),
  parameter: i18next.t('command_console_parameter', '参数'),
  required: i18next.t('command_console_required', '必填'),
  description: i18next.t('command_console_description', '说明'),
  defaultValue: i18next.t('command_console_default_value', '默认值'),
  yes: i18next.t('command_console_yes', '是'),
  no: i18next.t('command_console_no', '否'),
}));

export const getRenderErrors = localizedCopy(() => ({
  console: i18next.t(
    'command_console_render_errors_console',
    '命令控制台显示失败',
  ),
  result: i18next.t('command_console_render_errors_result', '命令结果显示失败'),
}));
