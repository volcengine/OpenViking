import { filesystemParameters } from './filesystem-parameters.js';
import { i18next } from '../../../i18n/instance.js';
import { localizedCopy } from '../../../shared/localized-copy.js';

export const getParametersCopy = localizedCopy(() => ({
  parameters: {
    'privacy-category': i18next.t(
      'console_parameters_privacy_category',
      '隐私配置分类',
    ),
    'privacy-target-key': i18next.t(
      'console_parameters_privacy_target_key',
      '隐私配置目标',
    ),
    'privacy-scan-uri': i18next.t(
      'console_parameters_privacy_scan_uri',
      '要扫描的文件或目录',
    ),
    'privacy-fix': i18next.t(
      'console_parameters_privacy_fix',
      '将命中值替换为隐私引用。省略时仅扫描。',
    ),
    'privacy-node-limit': i18next.t(
      'console_parameters_privacy_node_limit',
      '扫描节点数上限',
    ),
    path: i18next.t('console_parameters_path', '要导入的远程路径或 URL'),
    to: i18next.t('console_parameters_to', '写入的目标 URI'),
    parent: i18next.t('console_parameters_parent', '已存在的父目录 URI'),
    'parent-auto-create': i18next.t(
      'console_parameters_parent_auto_create',
      '父目录不存在时创建',
    ),
    reason: i18next.t('console_parameters_reason', '导入原因'),
    args: i18next.t('console_parameters_args', '以 JSON 对象提供解析参数'),
    'compile-args': i18next.t(
      'console_parameters_compile_args',
      '合法的 JSON 对象，用于保存模型和定时计划。字段名区分大小写。',
    ),
    'target-uri': i18next.t(
      'console_parameters_target_uri',
      'Skill 的目标根目录',
    ),
    content: i18next.t('console_parameters_content', '要写入记忆的纯文本'),
    'session-id': i18next.t(
      'console_parameters_session_id',
      '要写入并提交的会话 ID',
    ),
    limit: i18next.t('console_parameters_limit', '最多返回的条目数量'),
    'compile-name': i18next.t(
      'console_parameters_compile_name',
      '汉字、ASCII 字母、数字、下划线或连字符，区分大小写，首字符不能为连字符；空格和全角空格会自动转换为下划线。纯 ASCII 名称最多 64 个字符，含汉字的名称总长最多 32 个字符。同一用户内不可重名，不支持改名',
    ),
    'compile-from': i18next.t(
      'console_parameters_compile_from',
      '至少一个已存在且可读的来源目录，不接受单个文件。可重复传入 --from，或用英文逗号分隔多个 URI，重复项自动去重。',
    ),
    'compile-to': i18next.t(
      'console_parameters_compile_to',
      '可写的产物输出目录，建议使用独立的 viking://resources/… 目录。目录不存在时，服务端可创建。',
    ),
    from: i18next.t(
      'console_parameters_from',
      '已存在的来源目录 URI，可重复传入 --from，或用英文逗号分隔多个 URI',
    ),
    skill: i18next.t(
      'console_parameters_skill',
      '用于编译的 Skill 目录 URI，决定如何读取、整理和输出资料',
    ),
    instruction: i18next.t(
      'console_parameters_instruction',
      '补充语言、结构、引用及处理要求。省略时按 Skill 默认行为执行。',
    ),
    'task-type': i18next.t(
      'console_parameters_task_type',
      '按任务类型过滤，例如 add_resource、add_skill',
    ),
    'task-status': i18next.t(
      'console_parameters_task_status',
      '按任务状态过滤，例如 pending、running、completed、failed',
    ),
    'task-id': i18next.t('console_parameters_task_id', '异步任务 ID'),
    data: i18next.t(
      'console_parameters_data',
      'SKILL.md 原文、结构化 Skill JSON 或远程 Skill URL。与 --temp-file-id 二选一。',
    ),
    'resource-source': i18next.t(
      'console_parameters_resource_source',
      '要导入的本地路径或远程 URL。与 --temp-file-id 二选一。',
    ),
    'temp-file-id': i18next.t(
      'console_parameters_temp_file_id',
      '临时上传接口返回的文件 ID，用于替代来源参数。',
    ),
    'resource-instruction': i18next.t(
      'console_parameters_resource_instruction',
      '导入时附加的处理说明',
    ),
    'ignore-dirs': i18next.t(
      'console_parameters_ignore_dirs',
      '忽略的目录名，使用英文逗号分隔',
    ),
    include: i18next.t(
      'console_parameters_include',
      '包含的文件匹配模式，使用英文逗号分隔',
    ),
    exclude: i18next.t(
      'console_parameters_exclude',
      '排除的文件匹配模式，使用英文逗号分隔',
    ),
    'watch-interval': i18next.t(
      'console_parameters_watch_interval',
      '自动刷新间隔，单位分钟。0 表示不监控。',
    ),
    'resource-acl': i18next.t(
      'console_parameters_resource_acl',
      '资源 ACL 配置 JSON，包含 acl_mode 和 entries',
    ),
    telemetry: i18next.t(
      'console_parameters_telemetry',
      '请求服务端遥测，例如 {"summary":true}',
    ),
    ...filesystemParameters(),
  },
}));
