import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';

import { FloatingNotification } from '../../shared/feedback/floating-notification.js';
import type { TaskNotice } from './use-task-notices.js';
import { ChevronRightIcon } from '../../icons/index.js';

/** 折叠态最多露出几层，含最前面那张。 Collapsed shows at most this many layers. */
const MAX_VISIBLE = 3;
/** 展开过渡时长，与样式里的过渡保持一致。 Matches the transition in CSS. */
const UNFOLD_MS = 220;
/** 折叠态每层露出的高度，与样式里的 --ov-task-notice-expose 一致。 */
/** Exposure per layer while collapsed; mirrors --ov-task-notice-expose in the stylesheet. */
const EXPOSE_PX = 10;

/**
 * 任务通知的折叠堆叠。折叠时每层都是真实卡片，后几层是只有底栏高的窗口，卡片在窗口里
 * 底部对齐，只露出各自的底部一条；展开时窗口长回卡片高度，整摞向下铺开。
 *
 * Collapsed stacking for task notices. Every layer is a real card; the later ones are windows
 * one footer tall with the card bottom-aligned inside, exposing only a bottom strip. Expanding
 * grows each window back to the card's height, spreading the pile downwards.
 */
export function TaskNoticeStack({
  notices,
  onRemove,
  moreLabel,
  collapseLabel,
  closeLabel,
}: {
  notices: TaskNotice[];
  onRemove: (_id: string) => void;
  moreLabel: (_count: number) => string;
  collapseLabel: string;
  closeLabel: string;
}) {
  const [phase, setPhase] = useState<
    'collapsed' | 'opening' | 'expanded' | 'closing'
  >('collapsed');
  const expanded = phase === 'opening' || phase === 'expanded';
  const stacking = notices.length > 1;
  const showHistory = stacking && expanded;
  const collapsed = stacking && !showHistory;
  const [heights, setHeights] = useState<readonly number[] | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const collapseRef = useRef<HTMLButtonElement>(null);
  const focusToggle = useRef(false);
  // Effect necessity: controls stay mounted for animation, so move focus after their
  // accessibility state commits rather than relying on a new control mounting.
  // 必要性：控件为动效保持挂载，焦点需在可访问状态更新后移动，不能依赖新控件挂载。
  useEffect(() => {
    if (!focusToggle.current) {
      return;
    }
    focusToggle.current = false;
    (expanded ? collapseRef.current : moreRef.current)?.focus({
      preventScroll: true,
    });
  }, [expanded]);
  // Keep every layer mounted until closing finishes, including on a quick reversal.
  useEffect(() => {
    if (phase !== 'opening' && phase !== 'closing') {
      return;
    }
    const timer = window.setTimeout(
      () => setPhase(phase === 'opening' ? 'expanded' : 'collapsed'),
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        ? 0
        : UNFOLD_MS,
    );
    return () => window.clearTimeout(timer);
  }, [phase]);
  // Effect necessity: measure committed card content and the layers first mounted on opening.
  // Arco publishes cards after the layer mounts, so observe the card slots while
  // opening. Cancel the deferred measurement and observer on reversal or unmount.
  useEffect(() => {
    const list = listRef.current;
    if (!list) {
      return;
    }
    const measure = () =>
      Array.from(
        list.querySelectorAll<HTMLElement>('.ov-task-notice-stack__layer'),
      ).map(
        (layer) => layer.firstElementChild?.getBoundingClientRect().height ?? 0,
      );
    if (!showHistory) {
      setHeights(measure());
      return;
    }
    // 展开后延迟一帧补测：第 4 层起这次才渲染，先以 0 高度出现在页面上，浏览器记下这个
    // 起点；下一帧再写入实测高度，才会产生 0 → 内容高度这条过渡。
    // Measure one frame after expanding: new layers start at zero so the next frame's
    // measured heights produce a transition rather than only showing the final value.
    const timer = window.setTimeout(() => setHeights(measure()), 0);
    const observer =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(() => setHeights(measure()));
    list
      .querySelectorAll('.ov-task-notice-stack__card')
      .forEach((slot) => observer?.observe(slot));
    return () => {
      window.clearTimeout(timer);
      observer?.disconnect();
    };
  }, [showHistory, notices.length]);
  const expand = () => {
    focusToggle.current = true;
    setPhase('opening');
  };
  const collapse = () => {
    focusToggle.current = true;
    setPhase('closing');
    if (listRef.current) {
      listRef.current.scrollTop = 0;
    }
  };
  // 最新在前：useNotices 按到达顺序追加，折叠态露出最近几条。
  // Newest first: useNotices appends in arrival order, while collapsed strips show the latest.
  const ordered = [...notices].reverse();
  const visible =
    collapsed && phase === 'collapsed'
      ? ordered.slice(0, MAX_VISIBLE)
      : ordered;
  if (!notices.length) {
    return null;
  }
  return (
    <div
      className={[
        'ov-task-notice-stack',
        collapsed ? 'ov-task-notice-stack--collapsed' : '',
        phase === 'expanded' ? 'ov-task-notice-stack--settled' : '',
        phase === 'closing' ? 'ov-task-notice-stack--closing' : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {/* 列表单独承载滚动，收起按钮留在外面，避免长列表把它顶出屏幕。 */}
      {/* The list scrolls independently so a long list cannot push the collapse button away. */}
      <div ref={listRef} className="ov-task-notice-stack__list">
        {visible.map((notice, index) => (
          <div
            key={notice.id}
            ref={(layer) => {
              if (layer) {
                layer.inert = collapsed && index > 0;
              }
            }}
            className="ov-task-notice-stack__layer"
            style={
              {
                '--ov-task-notice-depth': index,
                // Both ends use concrete heights so opening and closing can transition.
                ...(index > 0
                  ? {
                      height: showHistory
                        ? heights && index < heights.length
                          ? `${heights[index]}px`
                          : '0px'
                        : `${index < MAX_VISIBLE ? EXPOSE_PX : 0}px`,
                    }
                  : {}),
              } as CSSProperties
            }
          >
            <div className="ov-task-notice-stack__card">
              <FloatingNotification
                className={`ov-task-notice-card ${notice.className ?? ''}`.trim()}
                type={notice.type}
                title={notice.title}
                content={notice.content}
                btn={notice.btn}
                closeLabel={closeLabel}
                dismiss={() => {
                  notice.onDismiss?.();
                  onRemove(notice.id);
                }}
              />
            </div>
            {stacking ? (
              index === 0 ? (
                <button
                  ref={moreRef}
                  type="button"
                  aria-expanded={expanded}
                  className="ov-task-notice-stack__more"
                  onClick={expand}
                  tabIndex={expanded ? -1 : 0}
                  aria-hidden={expanded}
                >
                  {moreLabel(notices.length - 1)}
                </button>
              ) : (
                <span
                  className="ov-task-notice-stack__more ov-task-notice-stack__more--placeholder"
                  aria-hidden="true"
                />
              )
            ) : null}
          </div>
        ))}
      </div>
      {/* Keep controls mounted so both opening and closing can fade smoothly. */}
      {stacking ? (
        <>
          <div className="ov-task-notice-stack__veil" aria-hidden="true" />
          <button
            ref={collapseRef}
            type="button"
            aria-expanded={expanded}
            className="ov-task-notice-stack__collapse"
            onClick={collapse}
            tabIndex={expanded ? 0 : -1}
            aria-hidden={!expanded}
          >
            <span>{collapseLabel}</span>
            <ChevronRightIcon
              aria-hidden="true"
              className="ov-task-notice-stack__collapse-icon"
            />
          </button>
        </>
      ) : null}
    </div>
  );
}
