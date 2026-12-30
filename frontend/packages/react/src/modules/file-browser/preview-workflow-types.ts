import type { ReactNode } from 'react';
import type { OvRequestOptions } from '../../client/types.js';
import type { Locale } from '../../shared/locale.js';

export type CanEditCompileSkill = (
  _skillUri: string,
  _compileName?: string,
) => boolean;

export type RenderCompileSourcePicker =
  import('react').ComponentType<FileBrowserCompileSourcePickerSlotProps>;

export interface FileBrowserCompileSourcePickerSlotProps {
  compileName?: string;
  ownerUserId?: string;
  skillUri: string;
  sources: readonly string[];
  saving: boolean;
  error: ReactNode;
  children: ReactNode;
  onChange: () => void;
  onCancel: () => void;
  onConfirm: (
    uris: readonly string[],
    fallbackSkillUri?: string,
  ) => Promise<void>;
}

export interface FileBrowserWorkflowLabels {
  configure: string;
  target: string;
  configurationHint: string;
  selectSources: string;
  selectSkill: string;
  editSchedule: string;
  selectFile: string;
  selectVersion: string;
  comparisonVersion: string;
  latest: string;
  rollback: string;
  rollbackBadge: string;
  deletedBadge: string;
  deletedVersion: string;
  rollbackTitle: string;
  rollbackConfirm: string;
  rollbackHint: string;
  rollbackUnchanged: string;
  rollbackSaved: string;
  importChoose: string;
  importDrop: string;
  importFormat: string;
  importInvalidFormat: string;
  importWriteRequired: string;
  configuration: string;
  configurationEmpty: string;
  historyEmpty: string;
  historyLimit: string;
  compareChanges: string;
  noChanges: string;
  addedLines: string;
  removedLines: string;
  copyOriginal: string;
  copyPath: string;
  pathCopied?: string;
  copied: string;
  historyPreview: string;
  historyView: string;
  historyMarkdown: string;
  version: string;
  importFile: string;
  importHint: string;
  importSubmit: string;
  imported: string;
  saved: string;
  cancel: string;
  save: string;
  failed: string;
  copyFailed: string;
  sourcesRequired: string;
  skillRequired: string;
  failureTitle: (action: string) => string;
  sources: string;
  skill: string;
  instruction: string;
  automatic: string;
  schedule: string;
  noSchedule: string;
  frequency: string;
  selectWeekday: string;
  weekdayRequired: string;
  hour: string;
  minute: string;
  timezone: string;
  daily: string;
  weekly: string;
  weeklySchedule?: (weekday: string) => string;
  time: string;
  weekday: string;
}
export interface PreviewWorkflowProps {
  uri: string;
  locale: Locale;
  text: Required<FileBrowserWorkflowLabels>;
  requestOptions?: OvRequestOptions;
  onUpdated: () => void;
  onClose: () => void;
}
export interface CompileConfig {
  compile_name?: string;
  owner_user_id?: string | null;
  args?: Record<string, unknown>;
  to: string;
  from: string[];
  skill: string;
  instruction: string | null;
  auto_update: boolean;
  update_schedule: {
    frequency: 'daily' | 'weekly';
    hour: number;
    minute: number;
    weekday?: number;
  } | null;
}
export interface PreviewHistoryEntry {
  id: string;
  snapshot: string;
  path: string;
  title: string;
  numbered?: boolean;
  restored?: boolean;
  note?: string;
  timestamp?: number;
}
