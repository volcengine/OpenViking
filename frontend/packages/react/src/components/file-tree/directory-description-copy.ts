import { i18next } from '../../i18n/instance.js';

export const directoryDescriptionCopy = () => ({
  description: {
    userRoot: i18next.t(
      'file_tree_info_description_user_root',
      '当前用户的上下文数据',
    ),
    memories: i18next.t(
      'file_tree_info_description_memories',
      '跨会话沉淀的长期记忆',
    ),
    peers: i18next.t(
      'file_tree_info_description_peers',
      '按应用或工作区隔离的上下文',
    ),
    privacy: i18next.t('file_tree_info_description_privacy', '密钥等敏感配置'),
    userResources: i18next.t(
      'file_tree_info_description_user_resources',
      '该用户的私有知识资料',
    ),
    sessions: i18next.t(
      'file_tree_info_description_sessions',
      '对话与任务运行记录',
    ),
    skills: i18next.t(
      'file_tree_info_description_skills',
      'Agent 可用的技能与工具',
    ),
    profile: i18next.t('file_tree_info_description_profile', '用户身份与背景'),
    preferences: i18next.t(
      'file_tree_info_description_preferences',
      '个性化偏好',
    ),
    entities: i18next.t(
      'file_tree_info_description_entities',
      '人物、项目、组织等实体',
    ),
    events: i18next.t(
      'file_tree_info_description_events',
      '按日期归档的关键事件',
    ),
    identity: i18next.t(
      'file_tree_info_description_identity',
      'Agent 名称与人设',
    ),
    soul: i18next.t('file_tree_info_description_soul', 'Agent 行为准则与边界'),
    cases: i18next.t(
      'file_tree_info_description_cases',
      '用于训练经验的交互案例',
    ),
    trajectories: i18next.t(
      'file_tree_info_description_trajectories',
      '可复用的任务执行轨迹',
    ),
    experiences: i18next.t(
      'file_tree_info_description_experiences',
      '自动提炼的执行经验',
    ),
    sharedResources: i18next.t(
      'file_tree_info_description_shared_resources',
      '团队成员共享的知识资料',
    ),
    agentRoot: i18next.t(
      'file_tree_info_description_agent_root',
      'Agent 的能力、工具与经验',
    ),
    agentEndpoints: i18next.t(
      'file_tree_info_description_agent_endpoints',
      '账号内共享的通信端点配置',
    ),
    agentPayments: i18next.t(
      'file_tree_info_description_agent_payments',
      '账号内共享的支付能力配置',
    ),
    agentSkills: i18next.t(
      'file_tree_info_description_agent_skills',
      '账号内可调用的技能定义',
    ),
    agentTools: i18next.t(
      'file_tree_info_description_agent_tools',
      '账号内共享的工具配置',
    ),
    memoryRoot: i18next.t(
      'file_tree_info_description_memory_root',
      '长期记忆与累积信息',
    ),
    resourceRoot: i18next.t(
      'file_tree_info_description_resource_root',
      'Agent 可引用的外部知识',
    ),
    sessionRoot: i18next.t(
      'file_tree_info_description_session_root',
      '用户的原始会话记录',
    ),
    systemRoot: i18next.t(
      'file_tree_info_description_system_root',
      '系统内置资源',
    ),
  },
});
