import { i18next } from '../../../i18n/instance.js';
import { localizedCopy } from '../../../shared/localized-copy.js';

export const getInterfaceCopy = localizedCopy(() => ({
  labels: {
    conversation: 'VikingBot',
    command: i18next.t('console_labels_command', '终端'),
    mode: i18next.t('console_labels_mode', '面板模式'),
    description: i18next.t(
      'console_labels_description',
      '连接你的资料、记忆与上下文，让每一份数据都成为可用的知识',
    ),
    clear: i18next.t('console_labels_clear', '新建会话'),
    history: i18next.t('console_labels_history', '命令历史'),
    emptyHistory: i18next.t('console_labels_empty_history', '暂无命令历史'),
  },
  noTasks: i18next.t('console_no_tasks', '暂无任务'),
  grepLimitReached: i18next.t(
    'console_grep_limit_reached',
    '已达到搜索上限，可能还有其他匹配结果。',
  ),
  telemetryResult: (value: string) =>
    i18next.t('console_telemetry_result', '遥测：{{value}}', { value }),
  taskResult: i18next.t('console_task_result', '任务结果'),
  localResourceImportHelp: i18next.t(
    'console_local_resource_import_help',
    '传入网页链接或仓库地址可直接导入。直接执行命令或仅传入本地路径，会打开「本地上传」页面，可选择文件或文件夹。',
  ),
  localResourceImportSummary: i18next.t(
    'console_local_resource_import_summary',
    '导入网页链接或仓库，也可打开「本地上传」选择文件或文件夹',
  ),
}));
