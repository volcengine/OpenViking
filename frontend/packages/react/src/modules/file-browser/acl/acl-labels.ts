import { getBuiltInLabels } from './built-in-labels.js';
import { type Locale, mergeLabels } from '../../../shared/locale.js';
import type {
  FileBrowserAclLabels,
  FileBrowserAclLevel,
} from '../acl-types.js';
export type AclText = Required<FileBrowserAclLabels>;
export const aclLabels = (_locale: Locale, labels?: FileBrowserAclLabels) =>
  mergeLabels(getBuiltInLabels(), labels);
export const levelLabel = (level: FileBrowserAclLevel, text: AclText) =>
  level === 'manage' ? text.manageLevel : text[level];
