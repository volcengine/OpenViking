import { getI18nLanguage, i18next } from '../../../i18n/instance.js';
import { localizedCopy } from '../../../shared/localized-copy.js';

const compileGuideHref = () =>
  getI18nLanguage() === 'en'
    ? 'https://docs.openviking.ai/en/features/context-compilation'
    : 'https://docs.openviking.net/zh/features/context-compilation';

export const getCommandGuidesCopy = localizedCopy(
  () =>
    ({
      commandGuides: {
        'add-resource': {
          description: i18next.t(
            'console_command_guides_add_resource_description',
            '传入网页链接或仓库地址可直接导入。导入本地文件时，请在浏览器中选择文件。',
          ),
          examples: [
            i18next.t(
              'console_command_guides_add_resource_examples_1',
              'ov add-resource https://github.com/volcengine/OpenViking/blob/main/docs/repository/README_CN.md',
            ),
          ],
        },
        'add-skill': {
          description: i18next.t(
            'console_command_guides_add_skill_description',
            '从远程地址安装 Skill，可通过 -p 选择目标技能目录。',
          ),
          examples: [
            'ov add-skill https://github.com/volcengine/OpenViking/tree/skills/llm-wiki -p viking://agent/skills',
          ],
        },
        'add-memory': {
          description: i18next.t(
            'console_command_guides_add_memory_description',
            '将事实、偏好或协作约定写入指定会话，再提交会话以提取记忆。',
          ),
          examples: [
            i18next.t(
              'console_command_guides_add_memory_examples_1',
              'ov add-memory "评审文档优先用表格对比方案" --session-id ov-command-console-demo',
            ),
          ],
        },
        find: {
          description: i18next.t(
            'console_command_guides_find_description',
            '按搜索词在当前上下文中做语义检索，返回匹配的资源、记忆或技能。',
          ),
          examples: [
            i18next.t(
              'console_command_guides_find_examples_1',
              'ov find "OpenViking 有什么价值？"',
            ),
          ],
        },
        'compile create': {
          description: i18next.t(
            'console_command_guides_compile_create_description',
            '创建并保存编译配置，包括配置名称、来源目录、输出目录、Skill 和编译要求。创建完成后，使用 compile 按名称执行编译。',
          ),
          examples: [
            'ov compile create --compile-name <name> --from <source-uri> --to <target-uri> --skill <skill-uri>',
          ],
          quickStart: {
            documentation: {
              label: i18next.t(
                'console_command_guides_compile_create_quick_start_documentation_label',
                '操作指南',
              ),
              href: compileGuideHref(),
            },
            steps: [
              {
                description: i18next.t(
                  'console_command_guides_compile_create_quick_start_steps_1_description',
                  '确认当前 Compile Runtime 使用的推理配置可用。内置 VikingBot Runtime 使用服务端 agent_loop 的 provider 和 model；Runtime 使用方舟接入点时，确认 OpenViking 数据库已完成配置，尚未配置则先在方舟控制台创建并关联。',
                ),
              },
              {
                description: i18next.t(
                  'console_command_guides_compile_create_quick_start_steps_2_description',
                  '导入资料。使用 add-resource 导入需要编译的资料。',
                ),
              },
              {
                description: i18next.t(
                  'console_command_guides_compile_create_quick_start_steps_3_description',
                  '创建编译配置。create 只保存配置，不会立即执行编译。',
                ),
                command:
                  'ov compile create --compile-name <name> --from <source-uri> --to <target-uri> --skill <skill-uri>',
              },
            ],
          },
        },
        compile: {
          description: i18next.t(
            'console_command_guides_compile_description',
            '基于 ov compile create 创建的编译配置，对已导入 OpenViking 的资料进行读取、整理和加工，并将结果写入目标目录。',
          ),
          examples: ['ov compile --compile-name <name>'],
          quickStart: {
            documentation: {
              label: i18next.t(
                'console_command_guides_compile_quick_start_documentation_label',
                '操作指南',
              ),
              href: compileGuideHref(),
            },
            steps: [
              {
                description: i18next.t(
                  'console_command_guides_compile_quick_start_steps_1_description',
                  '执行编译。使用已保存的编译配置。',
                ),
                command: 'ov compile --compile-name <name>',
              },
              {
                description: i18next.t(
                  'console_command_guides_compile_quick_start_steps_2_description',
                  '状态查询。使用返回的 task_id 查询执行状态。',
                ),
                command: 'ov task status <task_id>',
              },
            ],
          },
        },
      },
    }) as const,
);
