import type { RefObject } from 'react';
import type {
  FileBrowserActions,
  UseFileBrowserOptions,
  FileBrowserApi,
} from './file-browser-state-types.js';
import type { useBrowserDashboards } from './use-browser-dashboards.js';
import type { useFileBrowserTreeActions } from './use-file-browser-tree-actions.js';
import type { useFsTree } from './use-fs-tree.js';

export interface Options extends Pick<UseFileBrowserOptions, 'onSelect'> {
  confirmNavigation: FileBrowserApi['confirmNavigation'];
  activeUri: string | null;
  boards: Pick<
    ReturnType<typeof useBrowserDashboards>,
    'open' | 'selectDashboard' | 'close' | 'isOpen' | 'dashboards' | 'current'
  >;
  tree: Pick<
    ReturnType<typeof useFsTree>,
    'dirs' | 'rows' | 'open' | 'toggleExpand' | 'cancelReveal' | 'reveal'
  >;
  treeActions: ReturnType<typeof useFileBrowserTreeActions>['actions'];
  requestUri: (resource: string) => string;
  openResource: FileBrowserActions['openUri'];
  /** 记录或清除某个目标资源的跨文档锚点。 Record or clear a target's fragment. */
  onAnchorChange?: (uri: string, anchor?: string) => void;
  /** 与宿主共用的导航序号，任何入口的导航都推进它。 */
  navigationSequenceRef: RefObject<number>;
  /** 目标是否落在目录树的根子树内；与目录树定位使用同一规则。 */
  inRoot: (uri: string, signal: AbortSignal) => Promise<boolean>;
  rootCheck: RefObject<AbortController | null>;
  callerSignal?: AbortSignal;
  selectUri: (
    uri: string,
    row?: import('../../components/file-tree/index.js').FileTreeEntryRow,
  ) => void;
  setActiveKey: (key: string) => void;
}
