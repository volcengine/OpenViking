import { i18next } from '../../../i18n/instance.js';

export function directoryLabels() {
  return {
    tab: i18next.t('file_browser_directory', '目录'),
    folder: i18next.t('file_browser_directory_folder', '文件夹'),
    file: i18next.t('file_browser_directory_file', '文件'),
    more: i18next.t('file_browser_directory_more', '加载更多'),
    empty: i18next.t('file_browser_directory_empty', '此目录为空'),
    loaded: (total: number) =>
      i18next.t('file_browser_directory_loaded', '已加载 {total} 项', {
        total,
      }),
    total: (folders: number, files: number) =>
      i18next.t(
        'file_browser_directory_total',
        '{folders} 个文件夹 · {files} 个文件',
        { folders, files },
      ),
    list: i18next.t('file_browser_directory_list', '列表'),
    grid: i18next.t('file_browser_directory_grid', '图标'),
    name: i18next.t('file_browser_directory_name', '名称'),
    modified: i18next.t('file_browser_directory_modified', '修改日期'),
    size: i18next.t('file_browser_directory_size', '大小'),
    kind: i18next.t('file_browser_directory_kind', '类型'),
    preview: i18next.t('file_browser_directory_preview', '快速预览'),
    open: i18next.t('file_browser_directory_open', '打开'),
    close: i18next.t('file_browser_directory_close', '关闭'),
  };
}
