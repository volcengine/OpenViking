import { i18next } from '../../../i18n/instance.js';
import { localizedCopy } from '../../../shared/localized-copy.js';

export const getCompileArgsHelpCopy = localizedCopy(() => ({
  compileArgsHelp: {
    description: i18next.t(
      'console_compile_args_help_description',
      '模型和定时更新计划通过 --args 保存。下表字段均为该 JSON 对象中的字段。',
    ),
    options: [
      {
        token: 'model_name',
        description: i18next.t(
          'console_compile_args_help_options_1_description',
          '指定支持该参数的 Compile Runtime 使用的模型 endpoint ID 或模型名称。支持范围与默认模型由服务端 Runtime 配置决定；内置 VikingBot Runtime 不接受此字段。',
        ),
      },
      {
        token: 'auto_update',
        description: i18next.t(
          'console_compile_args_help_options_2_description',
          '布尔值。true 启用定时自动执行，必须同时提供有效的 update_schedule；false 关闭定时自动执行，但保留已保存的 update_schedule。省略时，有有效计划则为 true，否则为 false。',
        ),
      },
      {
        token: 'update_schedule',
        description: i18next.t(
          'console_compile_args_help_options_3_description',
          '使用 UTC 时间的定时计划。auto_update 为 true 时必填。',
        ),
      },
      {
        token: 'update_schedule.frequency',
        required: true,
        description: i18next.t(
          'console_compile_args_help_options_4_description',
          '执行频率，仅支持 daily（每天）或 weekly（每周）。',
        ),
      },
      {
        token: 'update_schedule.weekday',
        description: i18next.t(
          'console_compile_args_help_options_5_description',
          '仅用于 weekly。1–7 对应周一至周日；daily 不接受此字段。',
        ),
      },
      {
        token: 'update_schedule.hour',
        description: i18next.t(
          'console_compile_args_help_options_6_description',
          '执行小时，0–23。只传 hour 时，在该小时内稳定分配分钟。',
        ),
      },
      {
        token: 'update_schedule.minute',
        description: i18next.t(
          'console_compile_args_help_options_7_description',
          '执行分钟，0–59。只传 minute 时 hour 取 0；hour 和 minute 都省略时，在 00:00–03:59 内稳定分配时刻。',
        ),
      },
    ],
  },
}));
