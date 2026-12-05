import { i18next } from '../../../i18n/instance.js';

export const stepCopy = () => ({
  sourceTitle: (output: string) =>
    output === 'wiki'
      ? i18next.t('console_hitl_source_title_wiki', '选择生成 Wiki 的源目录')
      : i18next.t('console_hitl_source_title', '选择生成日报的源目录'),
  targetTitle: (output: string) =>
    output === 'wiki'
      ? i18next.t('console_hitl_target_title_wiki', 'Wiki 保存目录位置？')
      : i18next.t('console_hitl_target_title', '日报保存目录位置？'),
  skillTitle: (output: string) =>
    output === 'wiki'
      ? i18next.t('console_hitl_skill_title_wiki', '选择编译 Wiki 的 Skill')
      : i18next.t('console_hitl_skill_title', '选择编译日报的 Skill'),
  viewAllSources: (count: number) =>
    i18next.t('console_hitl_view_all_sources', '查看全部 {{count}} 个源目录', {
      count,
    }),
  confirmationTitles: {
    compile_output_type: i18next.t(
      'console_hitl_confirmation_titles_compile_output_type',
      '产物类型',
    ),
    compile_source: i18next.t(
      'console_hitl_confirmation_titles_compile_source',
      '数据源目录',
    ),
    compile_target: i18next.t(
      'console_hitl_confirmation_titles_compile_target',
      '输出目录',
    ),
    compile_name: i18next.t(
      'console_hitl_confirmation_titles_compile_name',
      '任务名称',
    ),
    compile_skill: i18next.t(
      'console_hitl_confirmation_titles_compile_skill',
      '编译技能',
    ),
    compile_instruction: i18next.t(
      'console_hitl_confirmation_titles_compile_instruction',
      '补充要求',
    ),
    compile_schedule: i18next.t(
      'console_hitl_confirmation_titles_compile_schedule',
      '更新的频次和时间',
    ),
  },
  titles: {
    compile_output_type: i18next.t(
      'console_hitl_titles_compile_output_type',
      '产物类型',
    ),
    compile_source: i18next.t(
      'console_hitl_titles_compile_source',
      '请选择需要编译的数据源目录',
    ),
    compile_target: i18next.t('console_hitl_titles_compile_target', '输出目录'),
    compile_name: i18next.t('console_hitl_titles_compile_name', '确认任务名称'),
    compile_skill: i18next.t('console_hitl_titles_compile_skill', '编译技能'),
    compile_instruction: i18next.t(
      'console_hitl_titles_compile_instruction',
      '填写补充要求',
    ),
    compile_schedule: i18next.t(
      'console_hitl_titles_compile_schedule',
      '更新的频次和时间？',
    ),
  },
});
