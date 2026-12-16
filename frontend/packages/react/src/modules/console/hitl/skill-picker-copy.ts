import { i18next } from '../../../i18n/instance.js';

export const skillPickerCopy = () => ({
  chooseCustomSkill: i18next.t(
    'console_hitl_choose_custom_skill',
    '选择自定义技能',
  ),
  skillDetails: i18next.t('console_hitl_skill_details', '详情'),
  wikiTaskName: i18next.t('console_hitl_wiki_task_name', 'wiki整理'),
  wikiScheduleTitle: i18next.t(
    'console_hitl_wiki_schedule_title',
    'Wiki 更新频次和时间?',
  ),
  wikiSkillPickerTitle: i18next.t(
    'console_hitl_wiki_skill_picker_title',
    '选择编译 Wiki 的 Skill',
  ),
  selectedSkill: i18next.t('console_hitl_selected_skill', '已选 skill：'),
  searchSkills: i18next.t('console_hitl_search_skills', 'skill 名称'),
  addSkill: i18next.t('console_hitl_add_skill', '添加 Skill'),
  skillUploadTitle: i18next.t(
    'console_hitl_skill_upload_title',
    '上传 skill 文件',
  ),
  skillFile: i18next.t('console_hitl_skill_file', 'skill 文件'),
  skillFileUploading: i18next.t('console_hitl_skill_file_uploading', '上传中…'),
  removeSkillFile: i18next.t('console_hitl_remove_skill_file', '移除文件'),
  skillSaveDirectory: i18next.t(
    'console_hitl_skill_save_directory',
    '保存到目录',
  ),
  skillUploadCancel: i18next.t('console_hitl_skill_upload_cancel', '取消'),
  skillUploadConfirm: i18next.t('console_hitl_skill_upload_confirm', '确定'),
  chooseSkillFile: i18next.t(
    'console_hitl_choose_skill_file',
    '点击或拖拽 SKILL.md 文件到此处上传',
  ),
  uploadSkill: i18next.t('console_hitl_upload_skill', '上传技能'),
  skillFileInvalid: i18next.t(
    'console_hitl_skill_file_invalid',
    '请选择一个名为 SKILL.md 的文件。',
  ),
  skillFileUnreadable: i18next.t(
    'console_hitl_skill_file_unreadable',
    '无法读取 SKILL.md，请重新选择文件。',
  ),
  skillUploadMissingPath: i18next.t(
    'console_hitl_skill_upload_missing_path',
    '上传结果缺少技能路径。',
  ),
});
