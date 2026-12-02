import type { renderErrors as EnglishRenderErrors } from './en-US.js';
import type { ShellLabels } from '../file-browser-labels.js';

const messages = {
  previewAiGenerated: 'AI 生成',
  formatCharacterCount: (count) => `${count.toLocaleString('zh-CN')} 字符数`,
  formatPreviewUpdatedAt: (time) => `更新于 ${time}`,
  previewModelNotice: '',
  accessDenied: '无权查看此节点。',
  traverseOnly: '此目录仅可展开以访问有权限的子节点。',
  systemDirectory: '选择此目录中的文件以预览内容。',
  empty: '从左侧选中一个文件预览',
  error: '目录加载失败',
  retry: '重试',
  refresh: '刷新',
  searchPlaceholder: '搜索文件和内容',
  searchTitle: '搜索文件和内容',
  searchEmptyTitle: '开始搜索',
  searchHint: '输入关键词后即可搜索上下文文件或目录',
  searchEmpty: '没有匹配的资源',
  searchFailed: '搜索失败',
  searchInvalidPattern:
    '正则表达式无效。请使用 ^test.* 匹配行首为 test 的内容；查找星号本身请用 \\*。',
  searchErrorDetails: '错误详情',
  searchModePlaceholders: {
    find: '搜索文件或目录',
    search: '输入需要结合会话理解的问题',
    grep: '输入正文正则，例如 test.*',
    glob: '输入文件模式，例如 **/*.md',
  },
  searchModeHints: {
    find: '基于向量匹配的语义检索',
    search: '携带上下文的语义检索',
    grep: '按正则表达式检索正文',
    glob: '按通配符匹配文件名',
  },
  searchAdvanced: '高级选项',
  searchClear: '清空',
  searchScopes: '目录',
  searchPickScope: '选择目录',
  searchAllScopes: '全部目录',
  searchCancelScopes: '取消',
  searchConfirmScopes: '确认',
  searchScopesUnsupported: '当前范围不支持按目录筛选',
  searchLevels: '内容',
  searchLevelLabels: ['L0 摘要', 'L1 概览', 'L2 全文'],
  searchTime: '时间',
  searchCreatedAt: '按创建时间',
  searchUpdatedAt: '按更新时间',
  searchSince: '起始时间',
  searchUntil: '结束时间',
  searchIgnoreCase: '忽略大小写',
  searchFilterUnsupported: '当前检索方式不支持此筛选',
  searchResultCount: (count) => `检索到 ${count} 条结果`,
  searchVia: '检索方式',
  searchVectorMode: '向量检索方式',
  searchSwitchMode: '切换',
  searchAdvancedLabel: '高级筛选',
  searchAdvancedLabelWithCount: (label, count) => `${label}（${count}）`,
  loading: '加载中…',
  searchDismiss: 'Esc 退出',
  searchLoading: '搜索中…',
  previewMode: '预览',
  sourceMode: '源码',
  copyPath: '复制路径',
  copyContent: '复制内容',
  copyContentCopied: '内容已复制',
  download: '下载',
  history: '查看历史版本',
  importPack: '导入 .ovpack',
  exportPack: '导出 .ovpack',
  deleteFile: '删除',
  deleteTitle: '删除文档？',
  deleteMessage: (name) =>
    `你正在删除文件“${name}”，删除后，将从文件系统移除，且你连接的 Agent 不会再读到它。确认删除吗？`,
  deleteFailed: '删除文档失败',
  deleteConfirm: '删除',
  deleteCancel: '取消',
  viewSwitch: '切换视图',
  resizeTree: '调整目录树大小',
  l0Summary: 'L0 摘要',
  l1Overview: 'L1 概览',
  emptyL0Summary: '暂无 L0 摘要',
  emptyL1Overview: '暂无 L1 概览',
  summaryEmpty: '暂无生成内容',
  summaryFailed: '摘要加载失败。',
} satisfies Required<ShellLabels>;

export default messages;

export const emptySummaries = { l0: '暂无 L0 摘要', l1: '暂无 L1 概览' };

export const stackedEmpty = '从上方选中一个文件预览';

export const missingResource = '此文件或目录不存在';

export const renderErrors = {
  browser: '文件浏览器显示失败',
  tree: '目录树显示失败',
  preview: '文件预览失败',
  search: '搜索结果显示失败',
} satisfies Record<keyof typeof EnglishRenderErrors, string>;
