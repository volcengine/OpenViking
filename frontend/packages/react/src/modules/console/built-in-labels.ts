import { i18next } from '../../i18n/instance.js';
import { localizedCopy } from '../../shared/localized-copy.js';
import { getInterfaceCopy } from './copy/interface.js';
import { getMemoryCommitCopy } from './copy/memory-commit.js';
import { getTaskNoticeCopy } from './copy/task-notice.js';
import { getCompileQuickInputsCopy } from './copy/compile-quick-inputs.js';
import { getCommandsCopy } from './copy/commands.js';
import { getCommandGuidesCopy } from './copy/command-guides.js';
import { getCompileArgsHelpCopy } from './copy/compile-args-help.js';
import { getParametersCopy } from './copy/parameters.js';
import { getCommandGroupsCopy } from './copy/command-groups.js';
import { getMessagesCopy } from './copy/messages.js';
export const getRenderErrors = localizedCopy(() => ({
  console: i18next.t('console_render_errors_console', '控制台显示失败'),
  toolbar: i18next.t('console_render_errors_toolbar', '工具栏显示失败'),
  command: i18next.t('console_render_errors_command', '命令面板显示失败'),
}));

export const getBuiltInLabels = localizedCopy(() => ({
  ...getInterfaceCopy(),
  ...getMemoryCommitCopy(),
  ...getTaskNoticeCopy(),
  ...getCompileQuickInputsCopy(),
  ...getCommandsCopy(),
  ...getCommandGuidesCopy(),
  ...getCompileArgsHelpCopy(),
  ...getParametersCopy(),
  ...getCommandGroupsCopy(),
  ...getMessagesCopy(),
}));
