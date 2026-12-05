import { getBuiltInLabels } from './built-in-labels.js';
import { useI18nRevision } from '../../shared/locale-context.js';
import type { Locale } from '../../shared/locale.js';
import { localizedCopy } from '../../shared/localized-copy.js';
import type { DirectoryTourStep, DirectoryTourTarget } from './types.js';

const targets = [
  { id: 'memories', target: 'userMemories' },
  { id: 'sessions', target: 'userSessions' },
  { id: 'personal-resources', target: 'userResources' },
  { id: 'shared-resources', target: 'sharedResources' },
  { id: 'experiences', target: 'userExperiences' },
  { id: 'peers', target: 'userPeers' },
] as const;

type Preset = readonly (DirectoryTourStep & {
  target: DirectoryTourTarget;
})[];

const getPreset = localizedCopy(() => {
  const { steps, next, done, retry, unavailable } = getBuiltInLabels();
  const presetSteps: Preset = targets.map((step) => ({
    ...step,
    ...steps[step.target],
  }));
  return {
    steps: presetSteps,
    labels: { next, done, retry, unavailable },
  };
});

/** Six standard directory steps in the current i18next language. */
export function getOpenVikingDirectoryTourSteps(_locale?: Locale): Preset {
  return getPreset().steps;
}

/** Localized steps and controls for a host-rendered tour. */
export function useOpenVikingDirectoryTourPreset() {
  useI18nRevision();
  return getPreset();
}

/** Initial preset snapshot retained for backwards compatibility. */
export const openVikingDirectoryTourSteps = getOpenVikingDirectoryTourSteps();
