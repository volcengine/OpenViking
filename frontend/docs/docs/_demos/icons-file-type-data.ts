export interface FileTypeIconEntry {
  id: string;
  group: 'file-types';
  key: string;
  sample: string;
  fixedColor?: boolean;
  keywords: string;
}

type FileTypeTuple = readonly [string, string, string, boolean?];

const FILE_TYPE_RAW: readonly FileTypeTuple[] = [
  ['markdown', 'README.md', 'markdown md mdx 文档 笔记 说明'],
  ['typescript', 'index.ts', 'typescript ts mts cts 代码 类型'],
  ['react', 'App.tsx', 'react tsx jsx 组件 前端'],
  ['javascript', 'index.js', 'javascript js mjs cjs 脚本'],
  ['json', 'package.json', 'json jsonc json5 jsonl 配置 数据'],
  ['yml', 'config.yaml', 'yaml yml 配置 清单'],
  ['html', 'index.html', 'html htm xhtml 网页 模板'],
  ['css', 'styles.css', 'css less styl postcss 样式'],
  ['sass', 'theme.scss', 'sass scss 样式 预处理器'],
  ['python', 'main.py', 'python py pyi 脚本 算法 AI'],
  ['go', 'main.go', 'golang go 服务端 后端'],
  ['rust', 'lib.rs', 'rust rs 系统编程 性能'],
  ['c', 'main.c', 'c h 头文件 底层'],
  ['cpp', 'engine.cpp', 'cpp cc cxx hpp c++ 原生'],
  ['swift', 'App.swift', 'swift ios macos 苹果'],
  ['ruby', 'Gemfile', 'ruby rb erb rakefile gemfile'],
  ['zig', 'build.zig', 'zig 系统语言'],
  ['bash', 'deploy.sh', 'bash sh zsh shell 命令行 脚本 终端'],
  ['database', 'schema.sql', 'database sql db sqlite sqlite3 数据库 表'],
  ['graphql', 'schema.graphql', 'graphql gql 查询 接口'],
  ['wasm', 'module.wasm', 'wasm wat wast webassembly 二进制'],
  ['docker', 'Dockerfile', 'docker dockerfile compose 容器 镜像'],
  ['terraform', 'main.tf', 'terraform tf tfvars tfstate 基础设施 云'],
  ['git', '.gitignore', 'git gitignore gitattributes 版本控制'],
  ['vue', 'App.vue', 'vue 前端 框架'],
  ['svelte', 'App.svelte', 'svelte 前端 框架'],
  ['astro', 'index.astro', 'astro 静态站点 前端'],
  ['nextjs', 'next.config.ts', 'nextjs next react 全栈'],
  ['vite', 'vite.config.ts', 'vite 构建 打包'],
  ['webpack', 'webpack.config.js', 'webpack 构建 打包'],
  ['babel', 'babel.config.js', 'babel 转译 编译'],
  ['biome', 'biome.json', 'biome 格式化 检查 lint'],
  ['eslint', 'eslint.config.js', 'eslint 代码检查 lint'],
  ['prettier', '.prettierrc', 'prettier 格式化 代码风格'],
  ['stylelint', '.stylelintrc', 'stylelint 样式检查'],
  ['oxc', '.oxlintrc.json', 'oxc oxlint 检查'],
  ['postcss', 'postcss.config.js', 'postcss 样式 插件'],
  ['tailwind', 'tailwind.config.ts', 'tailwind css 原子样式'],
  ['bootstrap', 'bootstrap.css', 'bootstrap 样式 框架'],
  ['browserslist', '.browserslistrc', 'browserslist 浏览器 兼容'],
  ['bun', 'bun.lock', 'bun 运行时 包管理'],
  ['npm', '.npmrc', 'npm 包管理 依赖'],
  ['svgo', 'svgo.config.js', 'svgo svg 压缩 优化'],
  ['vscode', 'app.code-workspace', 'vscode 编辑器 工作区'],
  ['claude', 'CLAUDE.md', 'claude agent 规范 提示词'],
  ['mcp', 'tools.mcp', 'mcp 协议 工具 上下文'],
  ['svg', 'logo.svg', 'svg 矢量 图标 图形'],
  [
    'image',
    'cover.png',
    'image png jpg jpeg gif webp avif heic 图片 照片 截图',
  ],
  ['font', 'font.woff2', 'font ttf otf woff woff2 eot 字体'],
  ['table', 'metrics.csv', 'table csv tsv xls xlsx ods 表格 电子表格 数据'],
  ['zip', 'release.tar.gz', 'zip tar gz tgz 7z rar xz jar 压缩包 归档 打包'],
  ['text', 'notes.txt', 'text txt log env ini cfg license 文本 日志 配置'],
  ['pdf', 'guide.pdf', 'pdf 文档 报告 电子书', true],
  ['word', 'spec.docx', 'word doc docx 办公 文档', true],
  ['ppt', 'deck.pptx', 'ppt pptx 幻灯片 演示文稿', true],
  ['audio', 'clip.mp3', 'audio mp3 wav flac aac ogg 音频 声音 音乐', true],
  ['video', 'demo.mp4', 'video mp4 mov webm mkv 视频 录像 演示', true],
  ['default', 'unknown.bin', 'default unknown 通用 默认 未知文件'],
];

export const FILE_TYPE_ICON_ENTRIES: readonly FileTypeIconEntry[] =
  FILE_TYPE_RAW.map(([key, sample, keywords, fixedColor]) => ({
    id: `ft:${key}`,
    group: 'file-types',
    key,
    sample,
    fixedColor,
    keywords,
  }));
