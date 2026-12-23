import { Indicator } from '#file-tree-basic-icons';

import { createContext, useContext, useMemo, useState } from 'react';
import { getI18n } from '@openviking/react/i18n';
import {
  FileTree,
  type FileTreeDirectoryIconSlotProps,
  type FileTreeRowSlotProps,
} from '@openviking/react/components/file-tree';
import { WikiBookIcon } from '@openviking/react/icons';
import '@openviking/react/components/file-tree/style.css';
import {
  USER,
  MEMORIES,
  RESOURCES,
  WIKI,
  PEERS,
  PAGE,
  TREE,
  COPY,
  INDICATORS,
  childrenOf,
  flatten,
  type Node,
} from '#file-tree-basic-data';

const TrailingContext = createContext<{
  text: (typeof COPY)['zh-CN'];
  onOpen: (label: string) => void;
}>({ text: COPY['zh-CN'], onOpen: () => {} });

// 保持组件插槽引用稳定，避免父组件重渲染时整行尾插槽卸载重建。
function FileTreeBasicRowTrailing({ row }: FileTreeRowSlotProps) {
  const { text, onOpen } = useContext(TrailingContext);
  const indicator = INDICATORS[row.uri];
  return indicator ? (
    <Indicator
      indicator={indicator}
      text={text}
      onOpen={(label) => onOpen(`${label} · ${row.name}`)}
    />
  ) : null;
}

function FileTreeBasicDirectoryIcon({
  row,
  children,
}: FileTreeDirectoryIconSlotProps) {
  const indicator = INDICATORS[row.uri];
  return indicator?.kind === 'wiki' ? (
    <WikiBookIcon width={14} height={14} />
  ) : (
    children
  );
}

const FILE_TREE_SLOTS = {
  directoryIcon: FileTreeBasicDirectoryIcon,
  rowTrailing: FileTreeBasicRowTrailing,
};

export default function FileTreeBasic() {
  const lang = getI18n().language?.startsWith('zh') ? 'zh-CN' : 'en-US';
  const t = COPY[lang];
  const [opened, setOpened] = useState('');
  // Directories expanded on first paint already carry their first page, so the
  // initial view shows content instead of an empty or loading row.
  const [open, setOpen] = useState<ReadonlySet<string>>(
    new Set([USER, MEMORIES, PEERS, RESOURCES, WIKI]),
  );
  const [loaded, setLoaded] = useState<Record<string, Node[]>>(() => ({
    [USER]: childrenOf(USER).slice(0, PAGE),
    [MEMORIES]: childrenOf(MEMORIES).slice(0, PAGE),
    [PEERS]: childrenOf(PEERS).slice(0, PAGE),
    [RESOURCES]: childrenOf(RESOURCES).slice(0, PAGE),
    [WIKI]: childrenOf(WIKI).slice(0, PAGE),
  }));
  const [loading, setLoading] = useState<ReadonlySet<string>>(new Set());
  // 默认选中一行，进页面就能看到选中态，不必先点一下。
  const [selected, setSelected] = useState<string>(`${MEMORIES}/profile.md`);

  /** Fetches one more page of children, showing the loading row meanwhile. */
  const loadPage = (uri: string) => {
    if (loading.has(uri)) return;
    setLoading((p) => new Set(p).add(uri));
    window.setTimeout(() => {
      setLoaded((p) => ({
        ...p,
        [uri]: childrenOf(uri).slice(0, (p[uri]?.length ?? 0) + PAGE),
      }));
      setLoading((p) => {
        const next = new Set(p);
        next.delete(uri);
        return next;
      });
    }, 400);
  };

  /** Opening fetches the first page; collapsing only hides rows. */
  const toggle = (node: Node) => {
    const next = new Set(open);
    if (!next.delete(node.uri)) {
      next.add(node.uri);
      if (!loaded[node.uri] && childrenOf(node.uri).length) loadPage(node.uri);
    }
    setOpen(next);
  };

  const rows = flatten(TREE, 0, { open, loaded, loading });

  const trailingValue = useMemo(() => ({ text: t, onOpen: setOpened }), [t]);

  return (
    <TrailingContext.Provider value={trailingValue}>
      <div>
        <div
          style={{
            height: 800,
            maxWidth: 380,
            border: '1px solid var(--color-border-2)',
            borderRadius: 8,
            overflow: 'hidden',
          }}
        >
          <FileTree
            rows={rows}
            selectedKey={selected}
            aria-label={t.treeLabel}
            operations={{
              select: (row) => {
                setSelected(row.uri);
                // 与宿主一致：点击行只展开，收起靠箭头。
                if (row.type === 'directory' && !open.has(row.uri)) toggle(row);
                return Promise.resolve();
              },
              toggleExpand: (row) => {
                toggle(row);
                return Promise.resolve();
              },
              loadMore: (row) => {
                if (row.parentId) loadPage(row.parentId);
                return Promise.resolve();
              },
            }}
            slots={FILE_TREE_SLOTS}
          />
        </div>
        {opened && (
          <div role="status" className="ov-demo-feedback">
            {opened}
          </div>
        )}
      </div>
    </TrailingContext.Provider>
  );
}
