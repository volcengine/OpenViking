import { i18next } from '../../../i18n/instance.js';
import { localizedCopy } from '../../../shared/localized-copy.js';

export const getCommandsCopy = localizedCopy(() => ({
  commands: {
    get: i18next.t('console_commands_get', '下载文件'),
    import: i18next.t('console_commands_import', '导入 OVPack'),
    export: i18next.t('console_commands_export', '导出 OVPack'),
    backup: i18next.t('console_commands_backup', '备份公共数据范围'),
    restore: i18next.t('console_commands_restore', '恢复备份'),
    'session new': i18next.t('console_commands_session_new', '新建会话'),
    'session list': i18next.t('console_commands_session_list', '列出会话'),
    'session get': i18next.t('console_commands_session_get', '查看会话详情'),
    'session get-session-context': i18next.t(
      'console_commands_session_get_session_context',
      '查看会话上下文',
    ),
    'session get-session-archive': i18next.t(
      'console_commands_session_get_session_archive',
      '查看会话归档',
    ),
    'session delete': i18next.t('console_commands_session_delete', '删除会话'),
    'session add-message': i18next.t(
      'console_commands_session_add_message',
      '添加会话消息',
    ),
    'session add-messages': i18next.t(
      'console_commands_session_add_messages',
      '批量添加会话消息',
    ),
    'session commit': i18next.t('console_commands_session_commit', '提交会话'),
    'session config set': i18next.t(
      'console_commands_session_config_set',
      '修改会话配置',
    ),
    'add-resource': i18next.t(
      'console_commands_add_resource',
      '导入网页链接、仓库或本地文件',
    ),
    'add-skill': i18next.t(
      'console_commands_add_skill',
      '添加 Skill 到技能目录',
    ),
    'add-memory': i18next.t('console_commands_add_memory', '直接添加记忆'),
    compile: i18next.t('console_commands_compile', '执行编译'),
    'compile create': i18next.t(
      'console_commands_compile_create',
      '创建编译配置，供 compile 执行',
    ),
    grep: i18next.t('console_commands_grep', '匹配资源文本'),
    glob: i18next.t('console_commands_glob', '匹配资源路径'),
    help: i18next.t('console_commands_help', '查看可用命令'),
    clear: i18next.t('console_commands_clear', '清空本地记录'),
    health: i18next.t('console_commands_health', '检查服务健康状态'),
    status: i18next.t('console_commands_status', '查看系统状态'),
    ls: i18next.t('console_commands_ls', '列出目录内容'),
    tree: i18next.t('console_commands_tree', '查看资源树'),
    stat: i18next.t('console_commands_stat', '查看资源属性'),
    read: i18next.t('console_commands_read', '读取精确资源内容'),
    abstract: i18next.t('console_commands_abstract', '读取 L0 摘要'),
    overview: i18next.t('console_commands_overview', '读取 L1 概览'),
    find: i18next.t('console_commands_find', '语义检索相关上下文'),
    search: i18next.t('console_commands_search', '通过查询规划检索'),
    mkdir: i18next.t('console_commands_mkdir', '创建目录'),
    cp: i18next.t('console_commands_cp', '复制资源'),
    mv: i18next.t('console_commands_mv', '移动资源'),
    rm: i18next.t('console_commands_rm', '删除资源'),
    write: i18next.t('console_commands_write', '更新已有资源'),
    'privacy fields': i18next.t(
      'console_commands_privacy_fields',
      '列出隐私字段元数据与引用',
    ),
    'privacy scan': i18next.t(
      'console_commands_privacy_scan',
      '扫描已存储内容中的登记隐私值',
    ),
    'task list': i18next.t('console_commands_task_list', '列出后台任务'),
    'task status': i18next.t('console_commands_task_status', '查看后台任务'),
    'task cancel': i18next.t(
      'console_commands_task_cancel',
      '请求取消后台任务',
    ),
  },
}));
