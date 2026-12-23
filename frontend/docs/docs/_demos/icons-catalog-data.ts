import type { ComponentType } from 'react';
import * as OvIcons from '@openviking/react/icons';
import type { IconProps, VikingBotIconName } from '@openviking/react/icons';
import catalogMeta from './icons-catalog-meta.json';

export type IconGroupId =
  'actions' | 'entities' | 'boards' | 'media' | 'viking-bot' | 'file-types';

type NamedGroup = Exclude<IconGroupId, 'viking-bot' | 'file-types'>;

export interface NamedIconEntry {
  id: string;
  group: NamedGroup;
  name: string;
  Icon?: ComponentType<IconProps>;
  defaultSize: number;
  fixedColor?: boolean;
  isLibrarySwatch?: boolean;
  keywords: string;
}

export interface VikingBotIconEntry {
  id: string;
  group: 'viking-bot';
  name: VikingBotIconName;
  defaultSize: number;
  keywords: string;
}

const ICON_COMPONENTS = OvIcons as unknown as Record<
  string,
  ComponentType<IconProps> | undefined
>;

export const NAMED_ICON_ENTRIES: readonly NamedIconEntry[] = (
  catalogMeta.named as [NamedGroup, string, number, string, boolean][]
).map(([group, name, defaultSize, keywords, fixedColor]) => ({
  id: `icon:${name}`,
  group,
  name,
  Icon: name === 'LibraryIcon' ? undefined : ICON_COMPONENTS[name],
  defaultSize,
  fixedColor,
  isLibrarySwatch: name === 'LibraryIcon',
  keywords,
}));

export const VIKING_BOT_ICON_ENTRIES: readonly VikingBotIconEntry[] = (
  catalogMeta.bot as [VikingBotIconName, string][]
).map(([name, keywords]) => ({
  id: `bot:${name}`,
  group: 'viking-bot',
  name,
  defaultSize: 16,
  keywords,
}));

export const LIBRARY_SWATCH_SAMPLES = [
  'notes',
  'guides',
  'research',
  'specs',
  'archive',
] as const;
