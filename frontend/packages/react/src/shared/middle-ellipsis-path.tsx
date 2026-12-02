import { useLayoutEffect, useRef, useState } from 'react';

import { Tooltip } from './primitives/tooltip/tooltip.js';

const VIKING_URI_PREFIX = 'viking://';
const ELLIPSIS = '…';

export interface DisplayPathParts {
  text: string;
  protocol: string;
  segments: string[];
  hasTrailingSlash: boolean;
}

/**
 * Split a path into its protocol and levels so the display can drop whole
 * levels instead of characters. The trailing slash is kept because a directory
 * URI and the file URI below it must stay distinguishable.
 */
export function splitDisplayPath(value: string): DisplayPathParts {
  const text = value.trim();
  const hasProtocol = text.startsWith(VIKING_URI_PREFIX);
  const body = hasProtocol ? text.slice(VIKING_URI_PREFIX.length) : text;
  const hasTrailingSlash = body.length > 1 && body.endsWith('/');
  const segments = (hasTrailingSlash ? body.slice(0, -1) : body)
    .split('/')
    .filter(Boolean);

  return {
    text,
    protocol: hasProtocol ? VIKING_URI_PREFIX : '',
    segments,
    hasTrailingSlash,
  };
}

/**
 * Show a path by dropping whole levels once the available width runs out. The
 * protocol, the root level and the last level stay visible; the levels in
 * between collapse into one ellipsis. A path that fits keeps its full text.
 *
 * A hint is only attached while something is hidden, because a fully visible
 * path needs none. The native title attribute waits about a second, so a hover
 * surface opens immediately and renders into the body where no ancestor clips it.
 */
export function MiddleEllipsisPath({
  value,
  className,
}: {
  value: string;
  className?: string;
}) {
  const containerRef = useRef<HTMLSpanElement | null>(null);
  const measureRef = useRef<HTMLSpanElement | null>(null);
  const [hiddenCount, setHiddenCount] = useState(0);
  const { text, protocol, segments, hasTrailingSlash } =
    splitDisplayPath(value);
  const isCollapsed = hiddenCount > 0;

  // useLayoutEffect 必要性：与浏览器布局这个外部系统同步。收起层级取决于容器
  // 的实际像素宽度与每段的自然宽度，两者只有提交后才能读取；宿主侧栏拖拽、
  // 窗口缩放都会在不触发本组件渲染的情况下改变宽度，无法在渲染或事件处理器中算。
  // 依赖变化或卸载时移除窗口监听并 disconnect 观察者，避免旧尺寸继续写状态。
  useLayoutEffect(() => {
    const container = containerRef.current;
    const measure = measureRef.current;

    if (!container || !measure) {
      return undefined;
    }

    // A collapsed path narrows itself, so measuring its own width would keep it
    // collapsed forever. The surrounding row owns the real available width, and
    // the icon, gaps and remove button inside the tag take their share of it.
    const availableWidth = () => {
      const row = container.closest<HTMLElement>('[data-reference-row]');
      if (!row) {
        return container.parentElement?.clientWidth ?? container.clientWidth;
      }

      let occupied = 0;
      for (const sibling of Array.from(row.children)) {
        if (sibling.contains(container)) {
          continue;
        }
        occupied += sibling.getBoundingClientRect().width;
        occupied +=
          Number.parseFloat(window.getComputedStyle(row).columnGap) || 0;
      }
      const tag = container.closest<HTMLElement>(
        '.ov-viking-bot__reference-tag',
      );
      if (tag) {
        const tagStyle = window.getComputedStyle(tag);
        occupied +=
          (Number.parseFloat(tagStyle.paddingLeft) || 0) +
          (Number.parseFloat(tagStyle.paddingRight) || 0);
        for (const sibling of Array.from(tag.children)) {
          if (sibling.contains(container)) {
            continue;
          }
          occupied += sibling.getBoundingClientRect().width;
          occupied += Number.parseFloat(tagStyle.columnGap) || 0;
        }
      }

      return Math.max(0, row.clientWidth - occupied);
    };

    const update = () => {
      // Levels are re-derived here so the effect depends on the path text alone.
      const { segments: parts } = splitDisplayPath(text);
      const available = availableWidth();
      const widthOf = (name: string) =>
        measure
          .querySelector<HTMLElement>(`[data-measure="${name}"]`)
          ?.getBoundingClientRect().width ?? 0;
      const protocolWidth = widthOf('protocol');
      const levelWidths = parts.map((_, index) => widthOf(`level-${index}`));
      const ellipsisWidth = widthOf('ellipsis');
      const total =
        protocolWidth + levelWidths.reduce((sum, item) => sum + item, 0);

      if (total <= available + 1) {
        setHiddenCount(0);
        return;
      }

      // Drop levels next to the root one at a time, always keeping root and last.
      const maxHidden = Math.max(0, parts.length - 2);
      let count = 0;
      let current = total;
      while (current > available + 1 && count < maxHidden) {
        count += 1;
        current -= levelWidths[count] ?? 0;
        if (count === 1) {
          current += ellipsisWidth;
        }
      }
      setHiddenCount(count);
    };

    update();

    // Panels are resized by dragging, so the window and any scrolling ancestor
    // can change the available width without resizing this element.
    const listen = () => update();
    window.addEventListener('resize', listen);
    window.addEventListener('scroll', listen, true);

    const resizeObserver =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(update);
    resizeObserver?.observe(container);
    if (resizeObserver && container.parentElement) {
      resizeObserver.observe(container.parentElement);
    }

    return () => {
      window.removeEventListener('resize', listen);
      window.removeEventListener('scroll', listen, true);
      resizeObserver?.disconnect();
    };
  }, [text]);

  const tail = segments.slice(1 + hiddenCount);
  const tailText = `${tail.join('/')}${
    hasTrailingSlash && tail.length ? '/' : ''
  }`;
  const rootText = `${protocol}${segments[0] ?? ''}${
    segments.length > 1 ? '/' : ''
  }`;

  return (
    <Tooltip content={text} placement="top" delay={0} disabled={!isCollapsed}>
      <span
        ref={containerRef}
        className={['ov-middle-ellipsis-path', className]
          .filter(Boolean)
          .join(' ')}
      >
        {/* The probe only reports each level's natural width; it carries the text
            through a pseudo element so DOM text, copying and screen readers never
            see the path twice. */}
        <span
          ref={measureRef}
          className="ov-middle-ellipsis-path__measure"
          aria-hidden="true"
        >
          {protocol ? (
            <span data-measure="protocol" data-text={protocol} />
          ) : null}
          {segments.map((segment, index) => (
            <span
              key={`${segment}-${index}`}
              data-measure={`level-${index}`}
              data-text={`${segment}${
                index < segments.length - 1 || hasTrailingSlash ? '/' : ''
              }`}
            />
          ))}
          <span data-measure="ellipsis" data-text={`${ELLIPSIS}/`} />
        </span>
        {isCollapsed ? (
          <>
            <span className="ov-middle-ellipsis-path__root">{rootText}</span>
            <span className="ov-middle-ellipsis-path__ellipsis">
              {ELLIPSIS}
            </span>
            {tail.length ? (
              <>
                <span className="ov-middle-ellipsis-path__separator">/</span>
                <span className="ov-middle-ellipsis-path__tail">
                  {tailText}
                </span>
              </>
            ) : null}
          </>
        ) : (
          <span className="ov-middle-ellipsis-path__full">{text}</span>
        )}
      </span>
    </Tooltip>
  );
}
