import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';

import type { NoticeListRenderInput } from '../../shared/primitives/notice/notice-stack.js';
import { ChevronRightIcon } from '../../icons/index.js';

/** 折叠态最多露出几层，含最前面那张。 Collapsed shows at most this many layers. */
const MAX_VISIBLE = 3;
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
  renderAnimatedNotice,
  moreLabel,
  collapseLabel,
}: NoticeListRenderInput & {
  moreLabel: (count: number) => string;
  collapseLabel: string;
}) {
  const [expanded, setExpanded] = useState(false);
  // 折叠态后两层在展开时要长高，高度只能从当前 DOM 量；展开后才出现的层由 settled 后的
  // 补测写入，避免停在 0 高度。
  // The two layers present while collapsed grow on expand and their heights can only be
  // measured from the current DOM. Layers that first appear on expansion get theirs from a
  // measurement after settling, so they never stay at zero height.
  const [heights, setHeights] = useState<readonly number[] | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const stacking = notices.length > 1;
  const showHistory = stacking && expanded;
  const collapsed = stacking && !showHistory;
  const focusToggle = useRef(false);
  const setToggle = useCallback((button: HTMLButtonElement | null) => {
    if (button && focusToggle.current) {
      focusToggle.current = false;
      button.focus({ preventScroll: true });
    }
  }, []);
  // Effect necessity: 层高只在 DOM 提交后才量得到，且折叠态与展开态的层数不同，必须分两次
  // 量；定时器给出过渡结束的明确时刻，清理时取消，避免打断后残留旧定时器覆盖新状态。
  // Effect necessity: layer heights exist only after commit, and the collapsed and expanded
  // states have different layer counts, so two passes are required. The timer marks the end of
  // the transition; cleanup cancels it so an interrupted transition cannot overwrite a newer
  // state.
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const measure = () =>
      Array.from(
        list.querySelectorAll<HTMLElement>('.ov-task-notice-stack__layer'),
      ).map((layer) => {
        const card = layer.querySelector<HTMLElement>('.ov-notification');
        const footer = layer.querySelector<HTMLElement>(
          '.ov-notification__footer',
        );
        // 首卡保留底栏占位，后两层会收起底栏，因此只有它们要减掉。
        // The first card keeps its footer's space; the later ones collapse it.
        const isFirst = layer === list.firstElementChild;
        return card
          ? Math.max(
              0,
              card.offsetHeight - (isFirst ? 0 : (footer?.offsetHeight ?? 0)),
            )
          : 0;
      });
    if (!showHistory) {
      setHeights(measure());
      return;
    }
    // 展开后延迟一帧补测：第 4 层起这次才渲染，先以 0 高度出现在页面上，浏览器记下这个
    // 起点；下一帧再写入实测高度，才会产生 0 → 内容高度这条过渡。同一次提交里写两端，
    // 浏览器只会看到终值。
    // Measure one frame after expanding: the fourth layer onwards render in this pass at height
    // 0, so the browser records that as the start; writing the measured heights on the next
    // frame produces the 0 → content height transition. Writing both ends in one commit shows
    // only the final value.
    const timer = window.setTimeout(() => setHeights(measure()), 0);
    return () => window.clearTimeout(timer);
    // 条数变化也要重新补测：展开态下来一条新通知时，它没有实测高度，会以 0 渲染并停在那里。
    // Re-measure when the count changes too: while expanded, a newly arrived notice has no
    // measured height and would stay at 0.
  }, [showHistory, notices.length]);
  const expand = () => {
    focusToggle.current = true;
    setExpanded(true);
  };
  const collapse = () => {
    focusToggle.current = true;
    setExpanded(false);
    if (listRef.current) listRef.current.scrollTop = 0;
  };
  // 最新在前：useNotices 按到达顺序追加，堆叠要的是「刚发生的在最上面」，因此倒序渲染。
  // 折叠态取倒序后的前几层，露出的就是最近几条。
  // Newest first: useNotices appends in arrival order, while the stack wants the latest notice
  // on top, so rendering reverses it. Collapsed takes the first few of that reversed list, so
  // the strips belong to the most recent notices.
  const ordered = [...notices].reverse();
  const visible = collapsed ? ordered.slice(0, MAX_VISIBLE) : ordered;
  return (
    <div
      className={[
        'ov-task-notice-stack',
        collapsed ? 'ov-task-notice-stack--collapsed' : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {/* 列表单独一层承载滚动，收起按钮留在外面，展开时不会被内容顶出屏幕。 */}
      {/* The list has its own scrolling layer; the collapse button stays outside so a long
            list cannot push it off screen. */}
      <div ref={listRef} className="ov-task-notice-stack__list">
        {visible.map((notice, index) => (
          <div
            key={notice.id}
            ref={(layer) => {
              if (layer) layer.inert = collapsed && index > 0;
            }}
            className="ov-task-notice-stack__layer"
            style={
              {
                '--ov-task-notice-depth': index,
                // 后两层的高度始终由内联值给出：折叠态是露出量，展开态是卡片高度。两端
                // 都是具体像素，浏览器才能在一次提交里看到变化并补上过渡；若一端交给样式
                // 的 auto，过渡会丢失。
                // The later layers always take their height from an inline value: the exposure
                // while collapsed, the card's height while expanded. Both ends are concrete
                // pixels, so the browser sees the change within one commit and transitions it;
                // leaving one end to the stylesheet's auto loses the transition.
                ...(index > 0
                  ? {
                      // 展开态里还没量到高度的层先写 0：它们在折叠态不存在，插入 DOM 时
                      // 若直接是内容高度就没有过渡可言。写 0 之后由 effect 立即补上实测值，
                      // 浏览器才会看到 0 → 内容高度这条变化。
                      // Layers whose height has not been measured yet start at 0: they do not
                      // exist while collapsed, and entering the DOM at their content height
                      // leaves nothing to transition. Writing 0 lets the effect fill in the
                      // measured value right after, so the browser sees 0 → content height.
                      height: showHistory
                        ? heights && index < heights.length
                          ? `${heights[index]}px`
                          : '0px'
                        : `${EXPOSE_PX}px`,
                    }
                  : {}),
              } as CSSProperties
            }
          >
            {renderAnimatedNotice(
              notice,
              // 底栏在堆叠时始终渲染：折叠态显示「N 个更多通知」，展开态由样式收起，
              // 这样切换时能过渡而不是整块消失。
              // The footer stays mounted while stacking: collapsed it reads "N more", and
              // expanded the styles collapse it, so the switch animates instead of popping.
              stacking ? (
                index === 0 && collapsed ? (
                  <button
                    ref={setToggle}
                    type="button"
                    aria-expanded={false}
                    className="ov-task-notice-stack__more"
                    onClick={expand}
                  >
                    {moreLabel(notices.length - 1)}
                  </button>
                ) : (
                  <span
                    className="ov-task-notice-stack__more ov-task-notice-stack__more--placeholder"
                    aria-hidden="true"
                  >
                    {index === 0 ? moreLabel(notices.length - 1) : undefined}
                  </span>
                )
              ) : undefined,
            )}
          </div>
        ))}
      </div>
      {/* 蒙层与收起按钮都只在展开态出现：折叠态本来就是收起的样子，不需要收起入口。 */}
      {/* Both the veil and the collapse button exist only while expanded: collapsed already
            is the collapsed state, so no collapse affordance is needed. */}
      {showHistory ? (
        <>
          <div className="ov-task-notice-stack__veil" aria-hidden="true" />
          <button
            ref={setToggle}
            type="button"
            aria-expanded={true}
            className="ov-task-notice-stack__collapse"
            onClick={collapse}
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
