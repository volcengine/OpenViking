import { i18next } from '../../i18n/instance.js';
import type { AgentConnectCatalogItem } from './catalog.js';

export function decorateAgentConnectItem(
  item: AgentConnectCatalogItem,
  overseasTagMode?: 'always' | 'never',
) {
  const defaultOverseas = item.id === 'codex' || item.id === 'claude-code';
  const overseas = item.overseas ?? (defaultOverseas ? 'default' : undefined);
  const showTag =
    !!overseas &&
    (overseasTagMode === 'always' ||
      (overseasTagMode === undefined && overseas === 'default'));
  if (!showTag) {
    return item;
  }
  const label = i18next.t('overseas', '境外');
  return item.tags.includes(label)
    ? item
    : { ...item, tags: [...item.tags, label] };
}

export function getNextAgentConnectTab(
  key: string,
  index: number,
  length: number,
) {
  switch (key) {
    case 'Home':
      return 0;
    case 'End':
      return length - 1;
    case 'ArrowRight':
      return (index + 1) % length;
    case 'ArrowLeft':
      return (index + length - 1) % length;
    default:
      return undefined;
  }
}
