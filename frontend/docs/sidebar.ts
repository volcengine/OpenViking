// 侧边栏的分组和页面只在这里写一遍，中英文共用，两种语言的页面顺序因此保持一致。
//
// Sidebar groups and pages are declared once and shared by both languages, so
// the page order stays identical.

type Lang = 'zh' | 'en';

interface Page {
  /** 相对分类目录的页面名，空字符串是分类概览。Page name under the category; empty is the overview. */
  slug: string;
  zh: string;
  en: string;
}

interface Group {
  zh: string;
  en: string;
  pages: Page[];
}

const guide: Group[] = [
  {
    zh: '开始使用',
    en: 'Get started',
    pages: [
      { slug: 'getting-started', zh: '快速开始', en: 'Quick start' },
      { slug: 'client', zh: '请求客户端', en: 'Request client' },
      { slug: 'i18n', zh: '国际化', en: 'Internationalization' },
    ],
  },
  {
    zh: '进阶能力',
    en: 'Integrations',
    pages: [
      { slug: 'analytics', zh: '操作与曝光埋点', en: 'Interaction analytics' },
      { slug: 'monitoring', zh: '前端监控', en: 'Frontend monitoring' },
      {
        slug: 'monitoring-events',
        zh: '监控事件目录',
        en: 'Monitoring event catalogue',
      },
    ],
  },
  {
    zh: '版本',
    en: 'Versions',
    pages: [{ slug: 'changelog', zh: '发布日志', en: 'Release notes' }],
  },
];

const components: Group[] = [
  {
    zh: '业务组件',
    en: 'Business components',
    pages: [{ slug: '', zh: '概览', en: 'Overview' }],
  },
  {
    zh: '文件与目录',
    en: 'Files and directories',
    pages: [
      { slug: 'file-tree', zh: 'FileTree 文件树', en: 'FileTree' },
      { slug: 'file-preview', zh: 'FilePreview 文件预览', en: 'FilePreview' },
    ],
  },
  {
    zh: '对话与命令',
    en: 'Conversation and commands',
    pages: [
      { slug: 'viking-bot', zh: 'VikingBot 对话', en: 'VikingBot' },
      {
        slug: 'command-console',
        zh: 'CommandConsole 命令控制台',
        en: 'CommandConsole',
      },
    ],
  },
  {
    zh: '账号与连接',
    en: 'Accounts and connections',
    pages: [
      {
        slug: 'agent-connect',
        zh: 'AgentConnect Agent 接入',
        en: 'AgentConnect',
      },
    ],
  },
  {
    zh: '基础展示与资源',
    en: 'Display and assets',
    pages: [
      {
        slug: 'middle-ellipsis-path',
        zh: 'MiddleEllipsisPath 路径显示',
        en: 'MiddleEllipsisPath',
      },
      {
        slug: 'error-content',
        zh: 'ErrorContent 错误展示',
        en: 'ErrorContent',
      },
      { slug: 'icons', zh: 'Icons 图标', en: 'Icons' },
    ],
  },
];

const modules: Group[] = [
  {
    zh: '区块',
    en: 'Blocks',
    pages: [
      { slug: '', zh: '概览', en: 'Overview' },
      { slug: 'file-browser', zh: 'FileBrowser 文件浏览', en: 'FileBrowser' },
      { slug: 'console', zh: 'Console 交互面板', en: 'Console' },
      {
        slug: 'scope-cascade',
        zh: 'ScopeCascade 级联选择',
        en: 'ScopeCascade',
      },
    ],
  },
];

// key 是 Rspress 用来选择侧边栏的路由前缀；dir 是分类所在的目录。
const categories = [
  { key: 'guide/', dir: 'guide', groups: guide },
  { key: 'components/', dir: 'components', groups: components },
  { key: 'modules/', dir: 'modules', groups: modules },
];

export function createSidebar(lang: Lang) {
  const prefix = lang === 'zh' ? '' : '/en';
  return Object.fromEntries(
    categories.map(({ key, dir, groups }) => [
      `${prefix}/${key}`,
      groups.map((group) => ({
        text: group[lang],
        items: group.pages.map((page) => ({
          text: page[lang],
          link: `${prefix}/${dir}/${page.slug}`,
        })),
      })),
    ]),
  );
}
