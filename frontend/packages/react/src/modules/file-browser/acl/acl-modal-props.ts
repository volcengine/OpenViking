import type { RefObject } from 'react';
import type { Locale } from '../../../shared/locale.js';
import type { OvIdentityValue } from '../../../client/types.js';
import type {
  FileBrowserAclContext,
  FileBrowserAclOptions,
  FileBrowserAclReport,
} from '../acl-types.js';
import type { AclText } from './acl-labels.js';

export interface AclModalProps {
  uri: string;
  open: boolean;
  text: AclText;
  locale: Locale;
  context: FileBrowserAclContext;
  triggerRef: RefObject<HTMLButtonElement | null>;
  accountId?: OvIdentityValue;
  userId?: OvIdentityValue;
  options?: FileBrowserAclOptions;
  onClose: () => void;
  onPermissionDenied: () => void;
  onUpdated: (_report: FileBrowserAclReport) => void;
}
