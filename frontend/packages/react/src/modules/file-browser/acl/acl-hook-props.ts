import type { Locale } from '../../../shared/locale.js';
import type { OvRequestOptions } from '../../../client/types.js';
import type {
  FileBrowserAclLabels,
  FileBrowserAclOptions,
} from '../acl-types.js';

export interface FileBrowserAclProps {
  uri: string | null;
  acl?: boolean | FileBrowserAclOptions;
  readOnly?: boolean;
  locale: Locale;
  labels?: FileBrowserAclLabels;
  requestOptions?: OvRequestOptions;
  refreshGeneration: number;
  refresh: () => Promise<void>;
}
