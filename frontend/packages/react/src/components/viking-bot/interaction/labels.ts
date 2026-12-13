import { getBuiltInLabels } from './built-in-labels.js';
import type { VikingBotInteractionLabels } from './types.js';
import { mergeLabels } from '../../../shared/locale.js';
import { lazyLabelSnapshot } from '../lazy-label-snapshot.js';

/** 内部完整文案类型，从公开类型派生，保证宿主可覆盖每一处文案。 */
export type InteractionLabels = Required<
  Omit<VikingBotInteractionLabels, 'progress'>
> & {
  progress: (index: number, total: number) => string;
};

export const DEFAULT_INTERACTION_LABELS: InteractionLabels =
  lazyLabelSnapshot(getBuiltInLabels);

export function resolveInteractionLabels(
  labels?: VikingBotInteractionLabels,
): InteractionLabels {
  return mergeLabels<InteractionLabels>(getBuiltInLabels(), labels);
}
