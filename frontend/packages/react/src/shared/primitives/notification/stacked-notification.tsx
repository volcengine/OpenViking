import { useLocale } from '../../locale-context.js';
import { getStackLabels } from './built-in-labels.js';
import { useEffect, useRef, useState, type CSSProperties } from 'react';

import type { NoticeListRenderInput } from '../notice/notice-stack.js';
import type { Locale } from '../../locale.js';
import { Notification } from './notification.js';
import type { NotificationItem } from './types.js';
import { useStackedNoticeHeights } from './use-stacked-notice-heights.js';
import { ChevronRightIcon } from '../../../icons/index.js';

export type { NotificationItem } from './types.js';

export interface StackedNotificationProps {
  /** 由宿主管理的列表，每条至少需要 id、type 和 content。Supply an ID, type and content per item. */
  notices: NotificationItem[];
  /** 日期、数字与布局使用的区域设置，文案由 i18n 控制。Formatting locale, separate from translation. */
  locale?: Locale;
  /** 指定挂载节点，省略使用默认浮层。Optional portal target. */
  container?: HTMLElement | null;
  /** 按需覆盖更多、收起和关闭提示。Optional stack and close labels. */
  labels?: {
    more?: (_count: number) => string;
    collapse?: string;
    close?: string;
  };
  /** 关闭或超时后按 id 更新列表。Remove the dismissed ID from notices. */
  onRemove: (_id: string) => void;
}

/**
 * 普通通知传 notices 和 onRemove。删除时回写列表，按钮放在条目的 btn 中。
 * Remove dismissed IDs from the host list. Labels inherit defaults.
 *
 * @example
 * ```tsx
 * import { useState } from 'react'
 * import { StackedNotification } from '@openviking/react/modules/console/stacked-notification'
 * import '@openviking/react/modules/console/stacked-notification/style.css'
 *
 * function Demo() {
 *   const [show, setShow] = useState(true)
 *   return <StackedNotification notices={show ? [{ id:'a', type:'info', content:'Done' }] : []} onRemove={() => setShow(false)} />
 * }
 * ```
 */
export function StackedNotification({
  locale: localeProp,
  notices,
  onRemove,
  labels,
  container,
}: StackedNotificationProps) {
  const locale = useLocale(localeProp);
  const text = getStackLabels();
  const moreLabel =
    labels?.more ??
    ((count: number) => text.moreNotices.replace('{count}', String(count)));
  return (
    <Notification
      locale={locale}
      labels={{ close: labels?.close ?? text.closeNotification }}
      notices={notices}
      onRemove={onRemove}
      container={container}
      renderList={(input) => (
        <WorkbenchTaskNoticeList
          {...input}
          moreLabel={moreLabel}
          collapseLabel={labels?.collapse ?? text.collapseAll}
        />
      )}
    />
  );
}

/** 折叠态最多露出几层，含最前面那张。 Collapsed shows at most this many layers. */
const MAX_VISIBLE = 3;
/** 展开过渡时长，与样式里的过渡保持一致。 Matches the transition in CSS. */
const UNFOLD_MS = 220;
/** 折叠态每层露出的高度，与样式里的 --ov-task-notice-expose 一致。 */
/** Exposure per layer while collapsed; mirrors --ov-task-notice-expose in the stylesheet. */
const EXPOSE_PX = 10;

/**
 * 任务与错误通知的折叠堆叠。折叠时每层都是真实卡片，后几层是只有底栏高的窗口，卡片在窗口里
 * 底部对齐，只露出各自的底部一条；展开时窗口长回卡片高度，整摞向下铺开。
 */
function WorkbenchTaskNoticeList({
  notices,
  renderAnimatedNotice,
  moreLabel,
  collapseLabel,
}: NoticeListRenderInput & {
  moreLabel: (_count: number) => string;
  collapseLabel: string;
}) {
  const [phase, setPhase] = useState<
    'collapsed' | 'opening' | 'expanded' | 'closing'
  >('collapsed');
  const expanded = phase === 'opening' || phase === 'expanded';
  const stacking = notices.length > 1;
  const showHistory = stacking && expanded;
  const collapsed = stacking && !showHistory;
  const noticeOrder = JSON.stringify(notices.map(({ id }) => id));
  const listRef = useRef<HTMLDivElement>(null);
  const heights = useStackedNoticeHeights(listRef, showHistory, noticeOrder);
  const moreRef = useRef<HTMLButtonElement>(null);
  const collapseRef = useRef<HTMLButtonElement>(null);
  const focusToggle = useRef(false);
  useEffect(() => {
    if (!focusToggle.current) {
      return;
    }
    focusToggle.current = false;
    (expanded ? collapseRef.current : moreRef.current)?.focus({
      preventScroll: true,
    });
  }, [expanded]);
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
  const ordered = [...notices].reverse();
  const visible =
    collapsed && phase === 'collapsed'
      ? ordered.slice(0, MAX_VISIBLE)
      : ordered;
  return (
    <div
      className={[
        'ov-workbench-task-notice-stack',
        collapsed ? 'ov-workbench-task-notice-stack--collapsed' : '',
        phase === 'expanded' ? 'ov-workbench-task-notice-stack--settled' : '',
        phase === 'closing' ? 'ov-workbench-task-notice-stack--closing' : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <div ref={listRef} className="ov-workbench-task-notice-stack__list">
        {visible.map((notice, index) => (
          <div
            key={notice.id}
            ref={(layer) => {
              if (layer) {
                layer.inert = collapsed && index > 0;
              }
            }}
            className="ov-workbench-task-notice-stack__layer"
            style={
              {
                '--ov-task-notice-depth': index,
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
            {renderAnimatedNotice(
              notice,
              stacking ? (
                index === 0 ? (
                  <button
                    ref={moreRef}
                    type="button"
                    aria-expanded={expanded}
                    className="ov-workbench-task-notice-stack__more"
                    onClick={expand}
                    tabIndex={expanded ? -1 : 0}
                    aria-hidden={expanded}
                  >
                    {moreLabel(notices.length - 1)}
                  </button>
                ) : (
                  <span
                    className="ov-workbench-task-notice-stack__more ov-workbench-task-notice-stack__more--placeholder"
                    aria-hidden="true"
                  />
                )
              ) : undefined,
            )}
          </div>
        ))}
      </div>
      {stacking ? (
        <>
          <div
            className="ov-workbench-task-notice-stack__veil"
            aria-hidden="true"
          />
          <button
            ref={collapseRef}
            type="button"
            aria-expanded={expanded}
            className="ov-workbench-task-notice-stack__collapse"
            onClick={collapse}
            tabIndex={expanded ? 0 : -1}
            aria-hidden={!expanded}
          >
            <span>{collapseLabel}</span>
            <ChevronRightIcon
              aria-hidden="true"
              className="ov-workbench-task-notice-stack__collapse-icon"
            />
          </button>
        </>
      ) : null}
    </div>
  );
}
