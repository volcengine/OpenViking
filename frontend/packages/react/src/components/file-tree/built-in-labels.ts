import { directoryDescriptionCopy } from './directory-description-copy.js';
import { i18next } from '../../i18n/instance.js';
import { localizedCopy } from '../../shared/localized-copy.js';

export const getBuiltInLabels = localizedCopy(() => ({
  search: i18next.t('file_tree_search', '搜索文件 ⌘+K...'),
  refresh: i18next.t('file_tree_refresh', '刷新文件树'),
  empty: i18next.t('file_tree_empty', '暂无文件'),
  emptyDirectory: i18next.t('file_tree_empty_directory', '该文件夹为空'),
  shared: i18next.t('file_tree_shared', '共享'),
  system: i18next.t('file_tree_system', '系统'),
  error: i18next.t('file_tree_error', '加载失败'),
  retry: i18next.t('file_tree_retry', '重试'),
  loadMore: i18next.t('file_tree_load_more', '加载更多'),
  loading: i18next.t('file_tree_loading', '加载中…'),
  expand: i18next.t('file_tree_expand', '展开 {name}'),
  collapse: i18next.t('file_tree_collapse', '收起 {name}'),
  info: {
    ...directoryDescriptionCopy(),
    triggerBehavior: {
      userRoot: i18next.t(
        'file_tree_info_trigger_behavior_user_root',
        '根据当前用户身份自动建立，无需手动创建',
      ),
      memories: i18next.t(
        'file_tree_info_trigger_behavior_memories',
        '提交会话、主动要求记住信息，或从会话中持续抽取',
      ),
      peers: i18next.t(
        'file_tree_info_trigger_behavior_peers',
        '以特定 peer 身份连接时建立，按 peer_id 隔离记忆与资料',
      ),
      userResources: i18next.t(
        'file_tree_info_trigger_behavior_user_resources',
        '导入资料时上传到该用户的私有资源目录',
      ),
      sessions: i18next.t(
        'file_tree_info_trigger_behavior_sessions',
        '会话调用 OpenViking 时建立，消息、工具调用与归档持续写入',
      ),
      skills: i18next.t(
        'file_tree_info_trigger_behavior_skills',
        '作为个人技能被创建、安装或导入',
      ),
      profile: i18next.t(
        'file_tree_info_trigger_behavior_profile',
        '对话中出现稳定、明确的用户背景或工作方式',
      ),
      preferences: i18next.t(
        'file_tree_info_trigger_behavior_preferences',
        '用户明确表达某个偏好、习惯或风格',
      ),
      entities: i18next.t(
        'file_tree_info_trigger_behavior_entities',
        '对话中出现值得保留的人物、项目或组织',
      ),
      events: i18next.t(
        'file_tree_info_trigger_behavior_events',
        '对话中出现重要决定、承诺、安排、进展或结果',
      ),
      identity: i18next.t(
        'file_tree_info_trigger_behavior_identity',
        '首次记忆抽取时初始化，之后由写入操作更新',
      ),
      soul: i18next.t(
        'file_tree_info_trigger_behavior_soul',
        '首次记忆抽取时初始化，之后由写入操作调整',
      ),
      cases: i18next.t(
        'file_tree_info_trigger_behavior_cases',
        '提交了任务明确、执行结果可评估的会话',
      ),
      trajectories: i18next.t(
        'file_tree_info_trigger_behavior_trajectories',
        '提交了包含决策、工具调用或多步执行的任务',
      ),
      experiences: i18next.t(
        'file_tree_info_trigger_behavior_experiences',
        '从任务案例与执行轨迹中提炼',
      ),
      sharedResources: i18next.t(
        'file_tree_info_trigger_behavior_shared_resources',
        '导入资料时上传到共享资源空间',
      ),
      agentEndpoints: i18next.t(
        'file_tree_info_trigger_behavior_agent_endpoints',
        '为账号注册集成端点时配置',
      ),
      agentPayments: i18next.t(
        'file_tree_info_trigger_behavior_agent_payments',
        '为账号开通支付能力时配置',
      ),
      agentSkills: i18next.t(
        'file_tree_info_trigger_behavior_agent_skills',
        '作为共享技能安装或导入，供所有 Agent 使用',
      ),
      agentTools: i18next.t(
        'file_tree_info_trigger_behavior_agent_tools',
        '为账号注册工具时配置',
      ),
    },
    field: {
      triggerBehavior: i18next.t(
        'file_tree_info_field_trigger_behavior',
        '触发行为',
      ),
      path: i18next.t('file_tree_info_field_path', '路径'),
    },
  },
}));
