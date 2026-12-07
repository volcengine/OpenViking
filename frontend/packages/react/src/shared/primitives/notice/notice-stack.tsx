/** Shared Arco Message/Notification stack (MIT); see LICENSE.arco-design. */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { TransitionGroup, CSSTransition } from 'react-transition-group';
import { usePortalTheme } from '../overlay/use-portal-theme.js';
import { Notice } from './notice.js';
import type { Ref, ReactNode } from 'react';
import type { NoticeItem, NoticeLabels } from './types.js';
import type { Locale } from '../../locale.js';
import { getI18nLocale } from '../../../i18n/instance.js';

/**
 * 列表渲染参数。调用方接管排布，但仍留在 portal 与主题作用域内。
 * List rendering inputs. The caller owns the layout while staying inside the portal and
 * theme scope.
 */
export interface NoticeListRenderInput {
  /** 要渲染的通知，按到达顺序。 Notices to render, in arrival order. */
  notices: readonly NoticeItem[];
  /** 关闭文案。 Close label. */
  closeLabel: string;
  /** 移除一条通知。 Removes one notice. */
  onRemove: (_id: string) => void;
  /** 渲染单条通知卡片，保留主题、关闭与无障碍语义。 Renders one card with its theme,
   * close button and accessibility intact. */
  renderNotice: (_notice: NoticeItem, _footer?: ReactNode) => ReactNode;
  /** 带飞入/飞出的单条渲染；需要进出场动画时用它。 One card with enter/exit animation. */
  renderAnimatedNotice: (_notice: NoticeItem, _footer?: ReactNode) => ReactNode;
}

interface Props {
  kind: 'notification' | 'toast';
  locale: Locale;
  labels: NoticeLabels;
  notices: NoticeItem[];
  onRemove: (_id: string) => void;
  container?: HTMLElement | null;
  contentRef?: Ref<HTMLDivElement>;
  /**
   * 接管列表排布，例如把通知堆叠起来。省略时按原样纵向排列并带进出场动画。
   * Takes over the list layout, for example to stack notices. Omit to keep the original
   * vertical list with enter/exit animation.
   */
  renderList?: (_input: NoticeListRenderInput) => ReactNode;
}

export function NoticeStack({
  kind,
  notices,
  onRemove,
  labels,
  container,
  contentRef,
  renderList,
}: Props) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [surface, setSurface] = useState<HTMLDivElement | null>(null);
  usePortalTheme(Boolean(surface) && !contentRef, anchor, surface);
  // Effect necessity: synchronize the browser's top layer after the portal DOM commits.
  // React cannot show/hide a popover declaratively; removing the surface hides it.
  // Browsers without Popover retain the fixed-position portal as the fallback.
  useEffect(() => {
    if (
      !surface ||
      container !== undefined ||
      typeof surface.showPopover !== 'function'
    ) {
      return;
    }
    surface.showPopover();
    return () => {
      if (surface.isConnected) {
        surface.hidePopover();
      }
    };
  }, [surface, container]);
  // 单条卡片：保留主题、关闭按钮与无障碍语义，供调用方自由排布。
  // One card: keeps its theme, close button and accessibility so the caller can place it.
  const renderNotice = (notice: NoticeItem, footer?: ReactNode) => (
    <Notice
      kind={kind}
      notice={notice}
      closeLabel={labels.close}
      onRemove={onRemove}
      active
      {...(footer ? { footer } : {})}
    />
  );
  const items = renderList ? (
    renderList({
      notices,
      closeLabel: labels.close,
      onRemove,
      renderNotice,
      renderAnimatedNotice: (notice, footer) => (
        <NoticeTransition
          key={notice.id}
          kind={kind}
          notice={notice}
          closeLabel={labels.close}
          onRemove={onRemove}
          {...(footer ? { footer } : {})}
        />
      ),
    })
  ) : (
    <TransitionGroup component={null}>
      {notices.map((notice) => (
        <NoticeTransition
          key={notice.id}
          kind={kind}
          notice={notice}
          closeLabel={labels.close}
          onRemove={onRemove}
        />
      ))}
    </TransitionGroup>
  );
  if (container !== undefined) {
    return (
      <>
        <span ref={anchor} hidden />
        {container
          ? createPortal(
              <div
                ref={setSurface}
                className={`ov-${kind}-stack__contribution`}
              >
                {items}
              </div>,
              container,
            )
          : null}
      </>
    );
  }
  return (
    <>
      {!contentRef && <span ref={anchor} hidden />}
      {createPortal(
        <div
          ref={setSurface}
          className={`ov-${kind}-stack`}
          {...{ popover: 'manual' }}
          role="region"
          aria-label={labels.region}
          lang={getI18nLocale()}
        >
          <div
            ref={contentRef}
            className={`ov-${kind}-stack__list`}
            aria-live="polite"
            aria-relevant="additions text"
          >
            {items}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

function NoticeTransition({
  kind,
  notice,
  closeLabel,
  onRemove,
  in: visible,
  onExited,
  footer,
}: {
  kind: 'notification' | 'toast';
  notice: NoticeItem;
  closeLabel: string;
  onRemove: (_id: string) => void;
  in?: boolean;
  onExited?: () => void;
  /** 卡片底部附加区域。 Extra strip at the card's bottom. */
  footer?: ReactNode;
}) {
  const nodeRef = useRef<HTMLDivElement>(null);
  return (
    <CSSTransition
      in={visible}
      nodeRef={nodeRef}
      timeout={200}
      classNames={`ov-${kind}-motion`}
      onExited={() => {
        onExited?.();
        notice.onClose?.();
      }}
    >
      <div ref={nodeRef} className={`ov-${kind}-stack__item`}>
        <Notice
          kind={kind}
          notice={notice}
          closeLabel={closeLabel}
          onRemove={onRemove}
          active={visible ?? true}
          {...(footer ? { footer } : {})}
        />
      </div>
    </CSSTransition>
  );
}
