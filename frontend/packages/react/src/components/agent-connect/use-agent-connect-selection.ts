import { useState } from 'react';
import { defaultAgentConnectIds, type AgentConnectCatalog } from './catalog.js';
import type { AgentConnectTabId } from './types.js';

interface GuideChoice {
  tab: AgentConnectTabId;
  itemId: string;
  guideId: string;
}

interface Selection {
  mainstream?: string;
  custom?: string;
  guide?: GuideChoice;
}

export function useAgentConnectSelection(
  catalog: AgentConnectCatalog | undefined,
  activeTab: AgentConnectTabId,
  controlledId?: string,
) {
  const [local, setLocal] = useState<Selection>({});
  const items = catalog?.[activeTab];
  const desiredId = controlledId ?? local[activeTab];
  const selected =
    items?.find(({ id }) => id === desiredId) ??
    items?.find(({ id }) => id === defaultAgentConnectIds[activeTab]);
  const { guide } = local;
  const validGuide =
    selected &&
    guide?.tab === activeTab &&
    guide.itemId === selected.id &&
    selected.guides.some(({ id }) => id === guide.guideId)
      ? guide
      : undefined;

  // 骨架屏没有目录可供校验。只有收到新目录后才清理失效的本地选择。
  if (catalog) {
    const mainstream = catalog.mainstream.some(
      ({ id }) => id === local.mainstream,
    )
      ? local.mainstream
      : undefined;
    const custom = catalog.custom.some(({ id }) => id === local.custom)
      ? local.custom
      : undefined;
    if (
      mainstream !== local.mainstream ||
      custom !== local.custom ||
      validGuide !== guide
    ) {
      setLocal({ mainstream, custom, guide: validGuide });
    }
  }

  return {
    selected,
    guideId: validGuide?.guideId ?? selected?.guides[0]?.id,
    selectItem(this: void, itemId: string) {
      setLocal((previous) => ({ ...previous, [activeTab]: itemId }));
    },
    selectGuide(this: void, guideId: string) {
      if (selected) {
        setLocal((previous) => ({
          ...previous,
          guide: { tab: activeTab, itemId: selected.id, guideId },
        }));
      }
    },
  };
}
