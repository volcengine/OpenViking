import { getRenderErrors, getBuiltInLabels } from './built-in-labels.js';
import { useI18nRevision } from '../../shared/locale-context.js';
import type { VikingBotLabels } from './model.js';
import { mergeLabels } from '../../shared/locale.js';
import { lazyLabelSnapshot } from './lazy-label-snapshot.js';

export const getDefaultLabels = getBuiltInLabels;

/** Retained for consumers that import the original default labels object. */
export const DEFAULT_LABELS: Required<VikingBotLabels> =
  lazyLabelSnapshot(getDefaultLabels);

export function resolveVikingBotLabels(
  labels?: VikingBotLabels,
): Required<VikingBotLabels> {
  const overrides = labels && {
    ...labels,
    copyMessage: labels.copyMessage ?? labels.copy,
    messageCopied: labels.messageCopied ?? labels.copied,
    copySessionId: labels.copySessionId ?? labels.copy,
    sessionIdCopied: labels.sessionIdCopied ?? labels.copied,
  };
  return mergeLabels<Required<VikingBotLabels>>(getBuiltInLabels(), overrides);
}

/** Private render-failure copy; independent of request errors and public label overrides. */
export function useRenderErrors() {
  useI18nRevision();
  return getRenderErrors();
}
