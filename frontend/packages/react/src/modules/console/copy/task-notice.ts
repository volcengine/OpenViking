import { i18next } from '../../../i18n/instance.js';
import { localizedCopy } from '../../../shared/localized-copy.js';

export const getTaskNoticeCopy = localizedCopy(() => ({
  taskNotice: {
    moreNotices: i18next.t(
      'console_task_notice_more_notices',
      '{count} 个更多通知',
    ),
    closeNotification: i18next.t(
      'console_task_notice_close_notification',
      '关闭通知',
    ),
    collapseAll: i18next.t('console_task_notice_collapse_all', '收起'),
    runningTitle: i18next.t('console_task_notice_running_title', '任务执行中'),
    completed: i18next.t('console_task_notice_completed', '任务完成'),
    completedHint: i18next.t(
      'console_task_notice_completed_hint',
      '可查看结果',
    ),
    cancelledTitle: i18next.t(
      'console_task_notice_cancelled_title',
      '任务已取消',
    ),
    running: i18next.t('console_task_notice_running', '可继续操作'),
    cancelled: i18next.t('console_task_notice_cancelled', '任务已取消'),
    queryFailed: i18next.t(
      'console_task_notice_query_failed',
      '暂时无法获取任务状态',
    ),
    taskNotFound: i18next.t('console_task_notice_task_not_found', '未找到任务'),
    failed: i18next.t('console_task_notice_failed', '任务失败'),
    partialTitle: i18next.t(
      'console_task_notice_partial_title',
      '任务部分完成',
    ),
    partialFailed: i18next.t(
      'console_task_notice_partial_failed',
      '部分条目失败，可重试或查看结果',
    ),
    progress: i18next.t(
      'console_task_notice_progress',
      '处理中，已完成 {completed}/{total}',
    ),
    openResult: i18next.t('console_task_notice_open_result', '查看结果'),
    retry: i18next.t('console_task_notice_retry', '重试'),
    expand: i18next.t('console_task_notice_expand', '展开'),
    collapse: i18next.t('console_task_notice_collapse', '收起'),
    fileProgress: i18next.t('console_task_notice_file_progress', '文件进度'),
    hideFileProgress: i18next.t(
      'console_task_notice_hide_file_progress',
      '收起文件进度',
    ),
    requery: i18next.t('console_task_notice_requery', '重新查询'),
    kinds: {
      resource: {
        running: i18next.t(
          'console_task_notice_kinds_resource_running',
          '数据导入中',
        ),
        completed: i18next.t(
          'console_task_notice_kinds_resource_completed',
          '数据导入成功',
        ),
        failed: i18next.t(
          'console_task_notice_kinds_resource_failed',
          '数据导入失败',
        ),
        partial: i18next.t(
          'console_task_notice_kinds_resource_partial',
          '数据导入部分完成',
        ),
        cancelled: i18next.t(
          'console_task_notice_kinds_resource_cancelled',
          '数据导入已取消',
        ),
      },
      skill: {
        running: i18next.t(
          'console_task_notice_kinds_skill_running',
          '技能导入中',
        ),
        completed: i18next.t(
          'console_task_notice_kinds_skill_completed',
          '技能导入成功',
        ),
        failed: i18next.t(
          'console_task_notice_kinds_skill_failed',
          '技能导入失败',
        ),
        partial: i18next.t(
          'console_task_notice_kinds_skill_partial',
          '技能导入部分完成',
        ),
        cancelled: i18next.t(
          'console_task_notice_kinds_skill_cancelled',
          '技能导入已取消',
        ),
      },
      memory: {
        running: i18next.t(
          'console_task_notice_kinds_memory_running',
          '记忆生成中',
        ),
        completed: i18next.t(
          'console_task_notice_kinds_memory_completed',
          '记忆生成成功',
        ),
        failed: i18next.t(
          'console_task_notice_kinds_memory_failed',
          '记忆生成失败',
        ),
        partial: i18next.t(
          'console_task_notice_kinds_memory_partial',
          '记忆生成部分完成',
        ),
        cancelled: i18next.t(
          'console_task_notice_kinds_memory_cancelled',
          '记忆生成已取消',
        ),
      },
      compile: {
        running: i18next.t(
          'console_task_notice_kinds_compile_running',
          '知识编译执行中',
        ),
        completed: i18next.t(
          'console_task_notice_kinds_compile_completed',
          '知识编译成功',
        ),
        failed: i18next.t(
          'console_task_notice_kinds_compile_failed',
          '知识编译失败',
        ),
        partial: i18next.t(
          'console_task_notice_kinds_compile_partial',
          '知识编译部分完成',
        ),
        cancelled: i18next.t(
          'console_task_notice_kinds_compile_cancelled',
          '知识编译已取消',
        ),
      },
    },
  },
}));
