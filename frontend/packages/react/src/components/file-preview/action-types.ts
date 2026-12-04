import type { ReactNode } from 'react';
import type { FilePreviewActions } from './types.js';

/** A host command. Return values are ignored; rejected promises report failure. */
export interface FilePreviewAction {
  key: string;
  /** Keep a frequently used command visible next to the view controls. */
  pinned?: boolean;
  icon: ReactNode;
  label: string;
  disabled?: boolean;
  className?: string;
  /** Use the action itself for clipboard feedback and keep its menu open. */
  copyFeedback?: { successLabel: string; identity?: string };
  onClick: () => unknown;
}

/** Ordered commands and groups; empty groups do not split adjacent commands. */
export type FilePreviewActionItems = readonly (
  FilePreviewAction | readonly FilePreviewAction[]
)[];

/** A factory can follow the active source and component-owned editing state. */
export type FilePreviewActionSource =
  | FilePreviewActionItems
  | ((context: FilePreviewActions) => FilePreviewActionItems);
