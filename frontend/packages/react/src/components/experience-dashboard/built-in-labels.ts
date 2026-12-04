import { i18next } from '../../i18n/instance.js';
import { localizedCopy } from '../../shared/localized-copy.js';

export const getRenderErrors = localizedCopy(() => ({
  dashboard: i18next.t(
    'experience_dashboard_render_errors_dashboard',
    '经验看板显示失败',
  ),
}));

export const getTrajectoryDetail = localizedCopy(() => ({
  body: i18next.t('experience_dashboard_trajectory_detail_body', '轨迹正文'),
  preview: i18next.t('experience_dashboard_trajectory_detail_preview', '预览'),
  emptyBody: i18next.t(
    'experience_dashboard_trajectory_detail_empty_body',
    '暂无轨迹正文',
  ),
  messages: i18next.t(
    'experience_dashboard_trajectory_detail_messages',
    '来源消息',
  ),
  emptyMessages: i18next.t(
    'experience_dashboard_trajectory_detail_empty_messages',
    '暂无来源消息',
  ),
  user: i18next.t('experience_dashboard_trajectory_detail_user', '用户'),
  agent: i18next.t('experience_dashboard_trajectory_detail_agent', '助手'),
  tool: i18next.t('experience_dashboard_trajectory_detail_tool', '工具'),
}));
