import { useLayoutEffect, useRef, useState } from 'react';
import { Tooltip } from '../../shared/primitives/tooltip/index.js';
import type { TooltipPlacement } from '../../shared/primitives/tooltip/types.js';
import { useViewActive } from '../../shared/view-activity.js';
import {
  measureAvailableWidth,
  splitDisplayPath,
  type DisplayPathParts,
} from './path-layout.js';

export { splitDisplayPath, type DisplayPathParts };

const ELLIPSIS = '…';

export interface MiddleEllipsisPathProps {
  /** 传入完整路径，折叠只影响展示。Full path, shortened only for display. */
  text: string;
  /** 折叠后的提示内容，默认显示完整路径。Full tooltip text override. */
  tooltipContent?: string;
  /** 提示位置，默认在上方。Tooltip placement, top by default. */
  tooltipPosition?: TooltipPlacement;
  /** 优先隐藏末段之前的目录。Collapse from the end while preserving the leaf. */
  collapseFromEnd?: boolean;
  /** 控制是否可用键盘聚焦。Controls keyboard focus. */
  focusable?: boolean;
  /** 由外层提供完整提示时关闭内部气泡。Disable the inner tooltip when the host provides one. */
  tooltipDisabled?: boolean;
  /** 附加样式类。Additional CSS class. */
  className?: string;
}

/**
 * 在宽度受限的容器内折叠路径。复制和导航继续使用完整 URI。
 * Only the displayed path is shortened.
 *
 * Show a path by dropping whole levels once the available width runs out. The
 * protocol and last level stay visible. With collapseFromEnd, levels are
 * removed starting before the last level, with the root removed only if needed.
 *
 * A hint is only attached while something is hidden, because a fully visible
 * path needs none. The native title attribute waits about a second, so a hover
 * surface opens immediately and renders into the body where no ancestor clips it.
 *
 * @example
 * ```tsx
 * import { MiddleEllipsisPath } from '@openviking/react/components/middle-ellipsis-path'
 * import '@openviking/react/components/middle-ellipsis-path/style.css'
 *
 * function Demo() {
 *   return <div style={{ width: 180 }}><MiddleEllipsisPath text="viking://resources/notes/2026/demo.md" /></div>
 * }
 * ```
 */
export function MiddleEllipsisPath({
  text: value,
  className,
  tooltipContent,
  tooltipPosition = 'top',
  collapseFromEnd = false,
  focusable,
  tooltipDisabled = false,
}: MiddleEllipsisPathProps) {
  const active = useViewActive();
  const containerRef = useRef<HTMLSpanElement | null>(null);
  const measureRef = useRef<HTMLSpanElement | null>(null);
  const [hiddenCount, setHiddenCount] = useState(0);
  const [textClipped, setTextClipped] = useState(false);
  const { text, protocol, segments, hasTrailingSlash } =
    splitDisplayPath(value);
  const isCollapsed = hiddenCount > 0;
  const truncated = isCollapsed || textClipped;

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

    const update = () => {
      // Levels are re-derived here so the effect depends on the path text alone.
      const { segments: parts } = splitDisplayPath(text);
      const available = measureAvailableWidth(container);
      const widthOf = (name: string) =>
        measure
          .querySelector<HTMLElement>(`[data-measure="${name}"]`)
          ?.getBoundingClientRect().width ?? 0;
      const protocolWidth = widthOf('protocol');
      const levelWidths = parts.map((_, index) => widthOf(`level-${index}`));
      const ellipsisWidth = widthOf('ellipsis');
      const total =
        protocolWidth + levelWidths.reduce((sum, item) => sum + item, 0);

      const lastIndex = parts.length - 1;
      const maxHidden = Math.max(0, lastIndex - (collapseFromEnd ? 0 : 1));
      let count = 0;
      let current = total;
      while (current > available + 1 && count < maxHidden) {
        count += 1;
        const index = collapseFromEnd ? lastIndex - count : count;
        current -= levelWidths[index] ?? 0;
        if (count === 1) {
          current += ellipsisWidth;
        }
      }
      setHiddenCount(count);
      const full = container.querySelector('.ov-middle-ellipsis-path__full');
      setTextClipped(!!full && full.scrollWidth > full.clientWidth + 1);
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
  }, [collapseFromEnd, isCollapsed, text]);

  const tailStart = collapseFromEnd ? segments.length - 1 : 1 + hiddenCount;
  const prefix = segments.slice(0, Math.max(0, tailStart - hiddenCount));
  const tail = segments.slice(tailStart);
  const tailText = `${tail.join('/')}${
    hasTrailingSlash && tail.length ? '/' : ''
  }`;
  const rootText = `${protocol}${prefix.map((segment) => `${segment}/`).join('')}`;
  const focusableTabIndex =
    !tooltipDisabled && (focusable ?? collapseFromEnd) && truncated
      ? 0
      : undefined;

  const path = (
    <span
      ref={containerRef}
      data-truncated={truncated || undefined}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Allow keyboard users to reveal the full truncated path.
      tabIndex={focusableTabIndex}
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
          <span className="ov-middle-ellipsis-path__ellipsis">{ELLIPSIS}</span>
          {tail.length ? (
            <>
              <span className="ov-middle-ellipsis-path__separator">/</span>
              <span className="ov-middle-ellipsis-path__tail">{tailText}</span>
            </>
          ) : null}
        </>
      ) : (
        <span className="ov-middle-ellipsis-path__full">{text}</span>
      )}
    </span>
  );

  return !tooltipDisabled ? (
    <Tooltip
      delay={0}
      content={!active || !truncated ? null : (tooltipContent ?? text)}
      placement={tooltipPosition}
      disabled={!active || !truncated}
    >
      {path}
    </Tooltip>
  ) : (
    path
  );
}
