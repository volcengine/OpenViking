import { i18next } from '../../../i18n/instance.js';
import { localizedCopy } from '../../../shared/localized-copy.js';

export const getMessagesCopy = localizedCopy(() => ({
  messages: {
    privacyUnavailable: (detail: string) =>
      [
        i18next.t(
          'console_messages_privacy_unavailable',
          '当前 OpenViking 服务未开放此隐私命令。',
        ),
        detail,
      ]
        .filter(Boolean)
        .join(' '),
    privacyPermissionDenied: (detail: string) =>
      [
        i18next.t(
          'console_messages_privacy_permission_denied',
          '没有权限执行此隐私命令。',
        ),
        detail,
      ]
        .filter(Boolean)
        .join(' '),
    localResourceImportOpened: () =>
      i18next.t(
        'console_messages_local_resource_import_opened',
        '请在本地上传页面选择文件或文件夹。',
      ),
    localResourceImportFlags: () =>
      i18next.t(
        'console_messages_local_resource_import_flags',
        '请在本地上传页面配置导入，或使用 --temp-file-id 按命令选项导入。',
      ),
    cancelled: () =>
      i18next.t(
        'console_messages_cancelled',
        '请求已取消；服务端可能仍在处理已接收的操作。',
      ),
    unavailableCommand: (value?: string) =>
      i18next.t(
        'console_messages_unavailable_command',
        '当前工作台不支持命令：{{value}}',
        { value },
      ),
    invalidOvpack: () =>
      i18next.t(
        'console_messages_invalid_ovpack',
        '请选择有效的 .ovpack 文件。',
      ),
    invalidOvpackDownload: () =>
      i18next.t(
        'console_messages_invalid_ovpack_download',
        '服务端未返回有效的 OVPack 压缩包。',
      ),
    missingUploadId: () =>
      i18next.t(
        'console_messages_missing_upload_id',
        '上传未返回临时文件 ID。',
      ),
    unknownCommand: () =>
      i18next.t(
        'console_messages_unknown_command',
        '未知命令。输入 ov help 查看可用命令。',
      ),
    shellSyntax: () =>
      i18next.t('console_messages_shell_syntax', '不支持 Shell 语法。'),
    templatePlaceholder: (value: string) =>
      i18next.t(
        'console_messages_template_placeholder',
        '请将占位符 {{value}} 替换为实际参数值。',
        { value },
      ),
    unclosedQuote: () =>
      i18next.t('console_messages_unclosed_quote', '引号或转义未闭合。'),
    unexpectedArgument: (value: string) =>
      i18next.t('console_messages_unexpected_argument', '未知参数：{{value}}', {
        value,
      }),
    duplicateArgument: (value: string) =>
      i18next.t('console_messages_duplicate_argument', '重复参数：{{value}}', {
        value,
      }),
    missingValue: (value: string) =>
      i18next.t('console_messages_missing_value', '参数缺少值：{{value}}', {
        value,
      }),
    expectedUri: (value: string) =>
      i18next.t('console_messages_expected_uri', '需要 Viking URI：{{value}}', {
        value,
      }),
    invalidArgument: (value: string) =>
      i18next.t('console_messages_invalid_argument', '无效参数 {{value}}', {
        value,
      }),
    missingArgument: (value: string) =>
      i18next.t('console_messages_missing_argument', '缺少参数 {{value}}', {
        value,
      }),
    compileNamedRunInputs: () =>
      i18next.t(
        'console_messages_compile_named_run_inputs',
        '请先使用 compile create 保存输入，再使用 compile --compile-name 执行。',
      ),
  },
}));
