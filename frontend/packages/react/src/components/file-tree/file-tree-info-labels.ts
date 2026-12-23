import { getBuiltInLabels } from './built-in-labels.js';
import type { FileTreeInfoKey, FileTreeInfoLabels } from './types.js';

export function resolveInfoCopy(
  key: FileTreeInfoKey,
  hostLabels: FileTreeInfoLabels | undefined,
): { description?: string; triggerBehavior?: string } {
  const defaults: FileTreeInfoLabels = getBuiltInLabels().info;
  const description =
    hostLabels?.description?.[key] ?? defaults.description?.[key] ?? undefined;
  const triggerBehavior =
    hostLabels?.triggerBehavior?.[key] ??
    defaults.triggerBehavior?.[key] ??
    undefined;

  return {
    description: description || undefined,
    triggerBehavior: triggerBehavior || undefined,
  };
}
