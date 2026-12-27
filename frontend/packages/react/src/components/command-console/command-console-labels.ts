import { getRenderErrors, getBuiltInLabels } from './built-in-labels.js';
import { useI18nRevision } from '../../shared/locale-context.js';
import type { CommandConsoleLabels } from './types.js';
import { mergeLabels } from '../../shared/locale.js';

export type ResolvedCommandConsoleLabels = Required<CommandConsoleLabels>;

export const DEFAULT_COMMAND_CONSOLE_LABELS: ResolvedCommandConsoleLabels =
  getBuiltInLabels();

export function resolveCommandConsoleLabels(
  labels?: CommandConsoleLabels,
): ResolvedCommandConsoleLabels {
  return mergeLabels<ResolvedCommandConsoleLabels>(getBuiltInLabels(), labels);
}

/** Private render-failure copy; independent of request errors and public label overrides. */
export function useRenderErrors() {
  useI18nRevision();
  return getRenderErrors();
}
