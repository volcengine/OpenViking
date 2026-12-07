import type { RefObject } from 'react';
import type { OvRequestOptions } from '../../client/types.js';
import type { Locale } from '../../shared/locale.js';
import type { ResolvedLabels } from './file-browser-labels.js';

export interface FileBrowserSearchProps {
  open: boolean;
  rootUri: string;
  triggerRef: RefObject<HTMLElement | null>;
  locale: Locale;
  text: ResolvedLabels;
  requestOptions?: OvRequestOptions;
  /** 高级面板是否展开；由宿主组件持有，左栏漏斗与弹窗内开关共用。 */
  advancedOpen: boolean;
  onToggleAdvanced: (open: boolean) => void;
  /** 打开搜索结果的 URI。Requests opening the search result URI. */
  onOpenResource: (uri: string) => void;
  onClose: () => void;
}
