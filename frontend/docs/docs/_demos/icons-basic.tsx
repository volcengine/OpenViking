import {
  Empty,
  Input,
  Message,
  Radio,
  Slider,
  Space,
  Tag,
  Tooltip,
  Typography,
} from '@arco-design/web-react';
import { getI18n } from '@openviking/react/i18n';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  NAMED_ICON_ENTRIES,
  VIKING_BOT_ICON_ENTRIES,
  type IconGroupId,
} from '#icons-catalog-data';
import { FILE_TYPE_ICON_ENTRIES } from '#icons-file-type-data';
import { ALL_SEARCHABLE_ICONS, rankIcons } from '#icons-search';
import { useIconsSemanticSearch } from '#use-icons-semantic';
import {
  FileTypeIconSection,
  NamedIconGrid,
  VikingBotIconGrid,
  type CopyMode,
} from '#icons-gallery-sections';
import '#icons-gallery.css';

type FilterGroup = 'all' | IconGroupId;

async function copyText(value: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // Fall through to execCommand on restricted or non-HTTPS origins.
    }
  }
  if (
    typeof document === 'undefined' ||
    typeof document.execCommand !== 'function'
  ) {
    return false;
  }
  const focused = document.activeElement;
  const field = document.createElement('textarea');
  field.value = value;
  field.setAttribute('readonly', '');
  field.setAttribute('aria-hidden', 'true');
  field.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0';
  document.body.appendChild(field);
  let copied = false;
  try {
    field.focus();
    field.select();
    field.setSelectionRange(0, value.length);
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    field.remove();
  }
  if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  return copied;
}

const GROUP_META: readonly { id: IconGroupId; zh: string; en: string }[] = [
  { id: 'actions', zh: '基础与操作', en: 'Actions & navigation' },
  { id: 'entities', zh: '作用域与实体', en: 'Scopes & entities' },
  { id: 'boards', zh: '看板与状态', en: 'Dashboards & status' },
  { id: 'media', zh: '媒体与办公文件', en: 'Media & office' },
  { id: 'viking-bot', zh: 'VikingBot 对话图标', en: 'VikingBotIcon' },
  { id: 'file-types', zh: '文件类型图标', en: 'File types (getFileTypeIcon)' },
];

function useDarkScheme(): 'light' | 'dark' {
  const [dark, setDark] = useState(
    () =>
      typeof document !== 'undefined' &&
      document.documentElement.classList.contains('dark'),
  );
  useEffect(() => {
    const root = document.documentElement;
    const sync = () => setDark(root.classList.contains('dark'));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);
  return dark ? 'dark' : 'light';
}

function sortByScore<T extends { id: string }>(
  list: readonly T[],
  scoreMap: ReadonlyMap<string, number>,
): T[] {
  return list
    .filter((item) => scoreMap.has(item.id))
    .sort((a, b) => (scoreMap.get(b.id) ?? 0) - (scoreMap.get(a.id) ?? 0));
}

export default function IconsExample() {
  const zh = Boolean(getI18n().language?.startsWith('zh'));
  const scheme = useDarkScheme();
  const [query, setQuery] = useState('');
  const [activeGroup, setActiveGroup] = useState<FilterGroup>('all');
  const [size, setSize] = useState<number>(20);
  const [copyMode, setCopyMode] = useState<CopyMode>('jsx');
  const [copiedId, setCopiedId] = useState('');
  const resetTimerRef = useRef<number | undefined>(undefined);

  const { status: semanticStatus, scores: semanticScores } =
    useIconsSemanticSearch(ALL_SEARCHABLE_ICONS, query);

  const scoreMap = useMemo(
    () => rankIcons(query, semanticScores),
    [query, semanticScores],
  );

  const visibleNamed = useMemo(
    () => sortByScore(NAMED_ICON_ENTRIES, scoreMap),
    [scoreMap],
  );
  const visibleBot = useMemo(
    () => sortByScore(VIKING_BOT_ICON_ENTRIES, scoreMap),
    [scoreMap],
  );
  const visibleFileTypes = useMemo(
    () => sortByScore(FILE_TYPE_ICON_ENTRIES, scoreMap),
    [scoreMap],
  );

  const handleCopy = async (id: string, snippet: string) => {
    const ok = await copyText(snippet);
    if (!ok) {
      Message.error(
        zh
          ? '复制失败，请检查浏览器剪贴板权限'
          : 'Copy failed. Check clipboard permissions.',
      );
      return;
    }
    setCopiedId(id);
    window.clearTimeout(resetTimerRef.current);
    resetTimerRef.current = window.setTimeout(() => setCopiedId(''), 1500);
    Message.success(zh ? `已复制：${snippet}` : `Copied: ${snippet}`);
  };

  useEffect(() => () => window.clearTimeout(resetTimerRef.current), []);

  const totalMatches =
    visibleNamed.length + visibleBot.length + visibleFileTypes.length;

  const showGroup = (id: IconGroupId) =>
    activeGroup === 'all' || activeGroup === id;

  const statusTag =
    semanticStatus === 'ready'
      ? {
          color: 'green',
          text: zh ? '语义向量检索已就绪' : 'Semantic vector search ready',
          tip: zh
            ? '已结合本地 BGE 语义向量与关键词混合召回'
            : 'Hybrid keyword + local BGE vector recall active',
        }
      : semanticStatus === 'loading'
        ? {
            color: 'arcoblue',
            text: zh
              ? '关键词检索 · 语义模型后台加载中'
              : 'Keyword search · Loading semantic model',
            tip: zh
              ? '当前即时响应关键词与同义词检索，模型加载完成后自动升级为向量混合检索'
              : 'Keyword and synonym search works immediately; upgrades to hybrid vector search once loaded',
          }
        : {
            color: 'gray',
            text: zh ? '关键词与同义词检索' : 'Keyword & synonym search',
            tip: zh
              ? '本地关键词与中英同义词检索'
              : 'Local keyword and bilingual synonym search',
          };

  return (
    <div className="ov-icons-gallery">
      <div className="ov-icons-gallery__toolbar">
        <div className="ov-icons-gallery__search-row">
          <Input.Search
            allowClear
            className="ov-icons-gallery__search"
            value={query}
            placeholder={
              zh
                ? '搜索 106 个图标：如 copy、垃圾桶、放大镜、压缩包、ts...'
                : 'Search 106 icons: copy, trash, search, zip, ts...'
            }
            onChange={setQuery}
          />
          <Tooltip content={statusTag.tip}>
            <Tag color={statusTag.color}>{statusTag.text}</Tag>
          </Tooltip>
        </div>

        <Space wrap align="center" size={12}>
          <Radio.Group
            type="button"
            size="small"
            value={activeGroup}
            onChange={(value) => setActiveGroup(value as FilterGroup)}
          >
            <Radio value="all">
              {zh
                ? `全部 (${ALL_SEARCHABLE_ICONS.length})`
                : `All (${ALL_SEARCHABLE_ICONS.length})`}
            </Radio>
            {GROUP_META.map((group) => (
              <Radio key={group.id} value={group.id}>
                {zh ? group.zh : group.en}
              </Radio>
            ))}
          </Radio.Group>

          <Space align="center" size={8}>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {zh ? '尺寸' : 'Size'}
            </Typography.Text>
            <Slider
              aria-label={zh ? '调整图标预览尺寸' : 'Adjust icon preview size'}
              min={12}
              max={48}
              step={1}
              value={size}
              style={{ width: 120 }}
              onChange={(value) => {
                if (typeof value === 'number') setSize(value);
              }}
            />
            <Typography.Text
              type="secondary"
              className="ov-icons-gallery__size-value"
            >
              {size}px
            </Typography.Text>
          </Space>

          <Space align="center" size={6}>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {zh ? '点击卡片复制' : 'Click card to copy'}
            </Typography.Text>
            <Radio.Group
              type="button"
              size="small"
              value={copyMode}
              onChange={(value) => setCopyMode(value as CopyMode)}
            >
              <Radio value="jsx">{zh ? 'JSX 代码' : 'JSX'}</Radio>
              <Radio value="import">{zh ? 'import 语句' : 'import'}</Radio>
            </Radio.Group>
          </Space>
        </Space>
      </div>

      {totalMatches === 0 ? (
        <Empty
          description={
            zh
              ? `未找到与「${query}」匹配的图标`
              : `No icons matching "${query}"`
          }
        />
      ) : null}

      {GROUP_META.map((group) => {
        if (!showGroup(group.id)) return null;
        if (group.id === 'viking-bot') {
          if (visibleBot.length === 0) return null;
          return (
            <div key={group.id} className="ov-icons-gallery__section">
              <div className="ov-icons-gallery__section-head">
                <Space align="center" size={8}>
                  <Typography.Text bold>
                    {zh ? group.zh : group.en}
                  </Typography.Text>
                  <Tag size="small">{visibleBot.length}</Tag>
                </Space>
              </div>
              <VikingBotIconGrid
                items={visibleBot}
                size={size}
                copyMode={copyMode}
                copiedId={copiedId}
                zh={zh}
                onCopy={(id, snippet) => {
                  void handleCopy(id, snippet);
                }}
              />
            </div>
          );
        }
        if (group.id === 'file-types') {
          if (visibleFileTypes.length === 0) return null;
          return (
            <div key={group.id} className="ov-icons-gallery__section">
              <div className="ov-icons-gallery__section-head">
                <Space align="center" size={8}>
                  <Typography.Text bold>
                    {zh ? group.zh : group.en}
                  </Typography.Text>
                  <Tag size="small">{visibleFileTypes.length}</Tag>
                </Space>
              </div>
              <FileTypeIconSection
                items={visibleFileTypes}
                size={size}
                scheme={scheme}
                copyMode={copyMode}
                copiedId={copiedId}
                zh={zh}
                onCopy={(id, snippet) => {
                  void handleCopy(id, snippet);
                }}
              />
            </div>
          );
        }
        const items = visibleNamed.filter((item) => item.group === group.id);
        if (items.length === 0) return null;
        return (
          <div key={group.id} className="ov-icons-gallery__section">
            <div className="ov-icons-gallery__section-head">
              <Space align="center" size={8}>
                <Typography.Text bold>
                  {zh ? group.zh : group.en}
                </Typography.Text>
                <Tag size="small">{items.length}</Tag>
              </Space>
            </div>
            <NamedIconGrid
              items={items}
              size={size}
              copyMode={copyMode}
              copiedId={copiedId}
              zh={zh}
              onCopy={(id, snippet) => {
                void handleCopy(id, snippet);
              }}
            />
          </div>
        );
      })}
    </div>
  );
}
