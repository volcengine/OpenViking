import { i18next } from '../../i18n/instance.js';
import { localizedCopy } from '../../shared/localized-copy.js';

export const getBuiltInLabels = localizedCopy(() => ({
  activityRunning: i18next.t('viking_bot_activity_running', '执行中'),
  activityCompleted: i18next.t('viking_bot_activity_completed', '已执行'),
  toolInput: i18next.t('viking_bot_tool_input', '输入'),
  toolOutput: i18next.t('viking_bot_tool_output', '输出'),
  similarity: i18next.t('viking_bot_similarity', '相似度'),
  session: i18next.t('viking_bot_session', '会话'),
  locateSession: i18next.t('viking_bot_locate_session', '在文件目录定位会话'),
  sessionHistory: i18next.t('viking_bot_session_history', '历史会话'),
  sessionActions: i18next.t('viking_bot_session_actions', '会话操作'),
  newSession: i18next.t('viking_bot_new_session', '新建会话'),
  emptySessions: i18next.t('viking_bot_empty_sessions', '暂无历史会话'),
  renameSessionAction: i18next.t('viking_bot_rename_session_action', '重命名'),
  removeSessionAction: i18next.t('viking_bot_remove_session_action', '删除'),
  renameSession: i18next.t('viking_bot_rename_session', '重命名会话'),
  removeSession: i18next.t('viking_bot_remove_session', '删除会话'),
  sessionName: i18next.t('viking_bot_session_name', '会话名称'),
  requiredSessionName: i18next.t(
    'viking_bot_required_session_name',
    '请输入会话名称',
  ),
  saveSessionName: i18next.t('viking_bot_save_session_name', '保存'),
  cancelSessionAction: i18next.t('viking_bot_cancel_session_action', '取消'),
  confirmSessionRemoval: i18next.t(
    'viking_bot_confirm_session_removal',
    '删除',
  ),
  sessionRemovalNotice: i18next.t(
    'viking_bot_session_removal_notice',
    '删除后无法恢复该会话。',
  ),
  renameSessionFailed: i18next.t(
    'viking_bot_rename_session_failed',
    '重命名会话失败。',
  ),
  removeSessionFailed: i18next.t(
    'viking_bot_remove_session_failed',
    '删除会话失败。',
  ),
  loading: i18next.t('viking_bot_loading', '加载中…'),
  loadMore: i18next.t('viking_bot_load_more', '加载更多'),
  reference: i18next.t('viking_bot_reference', '引用文件或目录'),
  searchReferences: i18next.t('viking_bot_search_references', '搜索文件或目录'),
  emptyReferences: i18next.t(
    'viking_bot_empty_references',
    '暂无匹配的文件或目录',
  ),
  removeReference: i18next.t('viking_bot_remove_reference', '移除引用'),
  openReference: i18next.t('viking_bot_open_reference', '打开 {uri}'),
  expandReference: i18next.t('viking_bot_expand_reference', '展开 {name}'),
  collapseReference: i18next.t('viking_bot_collapse_reference', '收起 {name}'),
  welcomeTitle: i18next.t('viking_bot_welcome_title', '欢迎使用 VikingBot'),
  welcomeDescription: i18next.t(
    'viking_bot_welcome_description',
    '连接你的资料、记忆与上下文，让每一份数据都成为可用的知识。',
  ),
  placeholder: i18next.t('viking_bot_placeholder', '可以基于目录进行问答'),
  send: i18next.t('viking_bot_send', '发送'),
  stop: i18next.t('viking_bot_stop', '停止'),
  attach: i18next.t('viking_bot_attach', '添加资源'),
  attachmentLimit: (limit: number) =>
    i18next.t(
      'viking_bot_attachment_limit',
      '单次最多上传 {formattedLimit} 个附件',
      { formattedLimit: new Intl.NumberFormat(i18next.language).format(limit) },
    ),
  removeAttachment: i18next.t('viking_bot_remove_attachment', '移除附件'),
  uploadingAttachment: i18next.t('viking_bot_uploading_attachment', '上传中…'),
  attachmentUploadFailed: i18next.t(
    'viking_bot_attachment_upload_failed',
    '附件上传失败',
  ),
  sendBlockedByAttachment: i18next.t(
    'viking_bot_send_blocked_by_attachment',
    '有附件上传失败，请先移除或重新上传后再发送',
  ),
  sendBlockedByUpload: i18next.t(
    'viking_bot_send_blocked_by_upload',
    '附件正在上传，请等待完成后再发送',
  ),
  copy: i18next.t('viking_bot_copy', '复制'),
  copied: i18next.t('viking_bot_copied', '已复制'),
  copySessionId: i18next.t('viking_bot_copy_session_id', '复制 Session ID'),
  sessionIdCopied: i18next.t(
    'viking_bot_session_id_copied',
    'Session ID 已复制',
  ),
  copyMessage: i18next.t('viking_bot_copy_message', '复制消息'),
  messageCopied: i18next.t('viking_bot_message_copied', '消息已复制'),
  copyMessageDebug: i18next.t(
    'viking_bot_copy_message_debug',
    '复制消息排查信息',
  ),
  copySessionDebug: i18next.t(
    'viking_bot_copy_session_debug',
    '复制当前已加载消息的排查元数据',
  ),
  debugCopied: i18next.t('viking_bot_debug_copied', '排查信息已复制'),
  debugCopyFailed: i18next.t(
    'viking_bot_debug_copy_failed',
    '排查信息复制失败，请重试。',
  ),
  reasoning: i18next.t('viking_bot_reasoning', '推理'),
  tool: i18next.t('viking_bot_tool', '工具调用'),
  toolPending: i18next.t('viking_bot_tool_pending', '等待中'),
  toolRunning: i18next.t('viking_bot_tool_running', '正在调用'),
  toolCompleted: i18next.t('viking_bot_tool_completed', '已调用'),
  toolError: i18next.t('viking_bot_tool_error', '调用失败'),
  context: i18next.t('viking_bot_context', '上下文'),
  empty: i18next.t('viking_bot_empty', '开始对话'),
  retry: i18next.t('viking_bot_retry', '重试'),
  unavailable: i18next.t('viking_bot_unavailable', 'VikingBot 暂不可用'),
}));

export const getRenderErrors = localizedCopy(() => ({
  bot: i18next.t('viking_bot_render_errors_bot', '对话区域显示失败'),
  list: i18next.t('viking_bot_render_errors_list', '消息列表显示失败'),
  message: i18next.t('viking_bot_render_errors_message', '消息显示失败'),
  composer: i18next.t('viking_bot_render_errors_composer', '输入区域显示失败'),
  interaction: i18next.t(
    'viking_bot_render_errors_interaction',
    '交互表单显示失败',
  ),
  header: i18next.t('viking_bot_render_errors_header', '会话工具栏显示失败'),
  footer: i18next.t('viking_bot_render_errors_footer', '对话附加内容显示失败'),
}));
