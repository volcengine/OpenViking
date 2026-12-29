import { i18next } from '../../../i18n/instance.js';
import { localizedCopy } from '../../../shared/localized-copy.js';

export const getMemoryCommitCopy = localizedCopy(() => ({
  memoryCommit: {
    success: i18next.t('console_memory_commit_success', '已抽取长期记忆'),
    empty: i18next.t(
      'console_memory_commit_empty',
      '当前会话暂无可生成的新记忆',
    ),
    skipped: i18next.t('console_memory_commit_skipped', '本轮未生成新记忆'),
    unconfirmed: i18next.t(
      'console_memory_commit_unconfirmed',
      '无法确认上一次记忆抽取请求是否成功。如需再次提交，请选择重试。',
    ),
    retryUnconfirmed: i18next.t(
      'console_memory_commit_retry_unconfirmed',
      '重试抽取',
    ),
    storageUnavailable: i18next.t(
      'console_memory_commit_storage_unavailable',
      '浏览器存储不可用，暂时无法抽取长期记忆',
    ),
    failed: i18next.t('console_memory_commit_failed', '会话提交失败'),
    completed: i18next.t('console_memory_commit_completed', '记忆提取已完成'),
    saved: i18next.t(
      'console_memory_commit_saved',
      '记忆已生成，并保存至目录文件',
    ),
    view: i18next.t('console_memory_commit_view', '查看记忆'),
  },
}));
