import { i18next } from '../../../i18n/instance.js';
import { localizedCopy } from '../../../shared/localized-copy.js';

export const getCommandGroupsCopy = localizedCopy(() => ({
  commandGroups: {
    transfer: i18next.t('console_command_groups_transfer', '文件传输'),
    session: i18next.t('console_command_groups_session', '会话'),
    core: i18next.t('console_command_groups_core', '核心流程'),
    filesystem: i18next.t('console_command_groups_filesystem', '文件系统'),
    search: i18next.t('console_command_groups_search', '搜索与上下文'),
    privacy: i18next.t('console_command_groups_privacy', '隐私'),
    status: i18next.t('console_command_groups_status', '配置与状态'),
  },
}));
