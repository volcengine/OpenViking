import { i18next } from '../../i18n/instance.js';
import { localizedCopy } from '../localized-copy.js';

export const getBuiltInLabels = localizedCopy(() => ({
  submitted: i18next.t('task_status_submitted', '任务已提交'),
  pending: i18next.t('task_status_pending', '等待执行'),
  running: i18next.t('task_status_running', '任务执行中'),
  cancelling: i18next.t('task_status_cancelling', '正在取消任务'),
  completed: i18next.t('task_status_completed', '任务已完成'),
  failed: i18next.t('task_status_failed', '任务执行失败'),
  cancelled: i18next.t('task_status_cancelled', '任务已取消'),
  invalidResponse: i18next.t(
    'task_status_invalid_response',
    '任务状态响应无效',
  ),
  queryError: i18next.t(
    'task_status_query_error',
    '暂时无法查询状态，正在重试',
  ),
  kinds: {
    resource: i18next.t('task_status_kinds_resource', '资源导入'),
    skill: i18next.t('task_status_kinds_skill', 'Skill 导入'),
    memory: i18next.t('task_status_kinds_memory', '记忆生成'),
    compile: i18next.t('task_status_kinds_compile', '上下文编译'),
  },
  task: i18next.t('task_status_task', '后台任务'),
}));
