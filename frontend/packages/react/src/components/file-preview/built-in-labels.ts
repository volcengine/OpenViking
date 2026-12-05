import { i18next } from '../../i18n/instance.js';
import { localizedCopy } from '../../shared/localized-copy.js';

export const getBuiltInLabels = localizedCopy(() => ({
  previewImage: i18next.t('file_preview_preview_image', '放大图片'),
  closePreview: i18next.t('file_preview_close_preview', '关闭预览'),
  previousImage: i18next.t('file_preview_previous_image', '上一张图片'),
  nextImage: i18next.t('file_preview_next_image', '下一张图片'),
  expandVideo: i18next.t('file_preview_expand_video', '放大视频'),
  videoTranscript: i18next.t('file_preview_video_transcript', '转录文稿'),
  videoFrames: (count: number) =>
    count
      ? i18next.t('file_preview_video_frames_detail', '抽帧图片 ({{count}})', {
          count,
        })
      : i18next.t('file_preview_video_frames', '抽帧图片'),
  videoSpeaker: i18next.t('file_preview_video_speaker', '说话人'),
  videoNoTranscript: i18next.t(
    'file_preview_video_no_transcript',
    '暂无转录文稿',
  ),
  videoNoFrames: i18next.t('file_preview_video_no_frames', '暂无抽帧图片'),
  showHiddenPath: i18next.t(
    'file_preview_show_hidden_path',
    '显示隐藏的路径层级',
  ),
  moreActions: i18next.t('file_preview_more_actions', '更多操作'),
  actionFailed: i18next.t('file_preview_action_failed', '操作失败'),
  copyPath: i18next.t('file_preview_copy_path', '复制路径'),
  copied: i18next.t('file_preview_copied', '路径已复制'),
  copyFailed: i18next.t('file_preview_copy_failed', '复制失败'),
  previewMode: i18next.t('file_preview_preview_mode', '预览'),
  sourceMode: i18next.t('file_preview_source_mode', '源码'),
  viewSwitch: i18next.t('file_preview_view_switch', '显示模式'),
  edit: i18next.t('file_preview_edit', '编辑'),
  editFile: i18next.t('file_preview_edit_file', '编辑文件'),
  save: i18next.t('file_preview_save', '保存'),
  editor: i18next.t('file_preview_editor', '编辑正文'),
  editorLoadFailed: i18next.t(
    'file_preview_editor_load_failed',
    '编辑器加载失败',
  ),
  highlightFailed: i18next.t(
    'file_preview_highlight_failed',
    '语法高亮加载失败',
  ),
  leaveEditing: i18next.t('file_preview_leave_editing', '取消'),
  retry: i18next.t('file_preview_retry', '重试'),
  loadFailed: i18next.t('file_preview_load_failed', '文件加载失败'),
  saveFailed: i18next.t('file_preview_save_failed', '保存失败'),
  discardTitle: i18next.t('file_preview_discard_title', '放弃未保存的改动？'),
  discardDescription: i18next.t(
    'file_preview_discard_description',
    '离开后，当前文件的未保存改动将丢失。',
  ),
  keepEditing: i18next.t('file_preview_keep_editing', '继续编辑'),
  discardDraft: i18next.t('file_preview_discard_draft', '放弃并离开'),
  versionNoteTitle: i18next.t(
    'file_preview_version_note_title',
    '填写版本备注',
  ),
  versionNoteLabel: i18next.t('file_preview_version_note_label', '描述'),
  versionNotePlaceholder: i18next.t(
    'file_preview_version_note_placeholder',
    '给当前版本写句说明',
  ),
  versionNoteCancel: i18next.t('file_preview_version_note_cancel', '取消'),
  versionNoteConfirm: i18next.t('file_preview_version_note_confirm', '确定'),
  versionNotCreated: i18next.t(
    'file_preview_version_not_created',
    '正文已保存，未创建新版本。',
  ),
  unsupported: i18next.t('file_preview_unsupported', '不支持预览此格式'),
  loading: i18next.t('file_preview_loading', '加载中…'),
  fileEmpty: i18next.t('file_preview_file_empty', '该文件为空'),
  noContent: i18next.t('file_preview_no_content', '暂无可显示内容'),
  truncated: i18next.t('file_preview_truncated', '仅显示部分内容'),
}));

export const getRenderErrors = localizedCopy(() => ({
  preview: i18next.t('file_preview_render_errors_preview', '文件预览失败'),
  content: i18next.t('file_preview_render_errors_content', '页签内容显示失败'),
  editor: i18next.t('file_preview_render_errors_editor', '文件编辑器显示失败'),
}));

export const getJsonPreviewLabels = localizedCopy(() => ({
  collapseLine: (lineNumber: number) =>
    i18next.t(
      'file_preview_json_preview_labels_collapse_line',
      '折叠第 {{lineNumber}} 行',
      { lineNumber },
    ),
  expandLine: (lineNumber: number) =>
    i18next.t(
      'file_preview_json_preview_labels_expand_line',
      '展开第 {{lineNumber}} 行',
      { lineNumber },
    ),
}));
