import { i18next } from '../../../i18n/instance.js';

export const filesystemParameters = () => ({
  all: i18next.t('console_parameters_all', '包含隐藏文件'),
  'abs-limit': i18next.t('console_parameters_abs_limit', '摘要长度限制'),
  'tree-level-limit': i18next.t(
    'console_parameters_tree_level_limit',
    '树深度限制',
  ),
  'fs-node-limit': i18next.t('console_parameters_fs_node_limit', '最大节点数'),
  long: i18next.t('console_parameters_long', '返回大小、模式和修改时间'),
  recursive: i18next.t('console_parameters_recursive', '递归处理子目录'),
  simple: i18next.t('console_parameters_simple', '只返回路径'),
  description: i18next.t('console_parameters_description', '目录描述'),
  acl: i18next.t(
    'console_parameters_acl',
    '资源访问控制 JSON，包含 acl_mode 和 entries',
  ),
  'from-uri': i18next.t('console_parameters_from_uri', '已存在的资源 URI'),
  'to-uri': i18next.t('console_parameters_to_uri', '目标 URI'),
  'summary-uri': i18next.t('console_parameters_summary_uri', '目录 URI'),
  'write-content': i18next.t(
    'console_parameters_write_content',
    '要写入资源的内容',
  ),
  append: i18next.t('console_parameters_append', '将内容追加到现有文件末尾'),
  'write-mode': i18next.t(
    'console_parameters_write_mode',
    '替换、追加或创建文件',
  ),
  wait: i18next.t('console_parameters_wait', '等待处理完成'),
  query: i18next.t(
    'console_parameters_query',
    '输入检索关键词或自然语言问题，也可以提供图片',
  ),
  image: i18next.t(
    'console_parameters_image',
    '以图检索，支持 HTTPS URL、Viking URI 和 data:image URL',
  ),
  mode: i18next.t(
    'console_parameters_mode',
    'list 返回排序后的结果列表，context 返回组装后的上下文',
  ),
  'search-session-id': i18next.t(
    'console_parameters_search_session_id',
    '上下文检索可关联的会话 ID',
  ),
  'search-target-uri': i18next.t(
    'console_parameters_search_target_uri',
    '限定检索范围，可传单个 URI 或用英文逗号分隔多个 URI。search 仅在 list 模式下支持',
  ),
  'node-limit': i18next.t('console_parameters_node_limit', '最多返回的结果数'),
  threshold: i18next.t('console_parameters_threshold', '最低相关分数'),
  level: i18next.t(
    'console_parameters_level',
    '按内容层级筛选排序结果，0 为摘要，1 为概览，2 为文件',
  ),
  after: i18next.t('console_parameters_after', '只包含此时间之后的结果'),
  before: i18next.t('console_parameters_before', '只包含此时间之前的结果'),
  'events-time-decay-protection': i18next.t(
    'console_parameters_events_time_decay_protection',
    '事件记忆开始衰减前的保护期，可填 30m、24h 或 7d 等，填 0 表示立即衰减',
  ),
  'search-root-uri': i18next.t(
    'console_parameters_search_root_uri',
    '搜索根 URI',
  ),
  'grep-pattern': i18next.t(
    'console_parameters_grep_pattern',
    '用于匹配的文本或正则表达式',
  ),
  'glob-pattern': i18next.t(
    'console_parameters_glob_pattern',
    '用于匹配的 glob 表达式，例如 *.md',
  ),
  'ignore-case': i18next.t(
    'console_parameters_ignore_case',
    '匹配时忽略大小写',
  ),
  'exclude-uri': i18next.t(
    'console_parameters_exclude_uri',
    '跳过此 URI 前缀下的匹配',
  ),
  'level-limit': i18next.t(
    'console_parameters_level_limit',
    '最大目录遍历深度',
  ),
});
