import { Button, Modal } from '@arco-design/web-react';
import { i18next } from '../../i18n/instance.js';
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react';
import { IconClose } from '@arco-design/web-react/icon/index.js';
import { useLocale } from '../locale-context.js';
import { getI18nLocale } from '../../i18n/instance.js';

import type { Locale } from '../locale.js';
import { useViewActive } from '../view-activity.js';
import { NotificationScope } from './notification-scope.js';

export function ScopedModal({
  open,
  title,
  triggerRef,
  id,
  className,
  style,
  locale: localeProp,
  onClose,
  afterClose,
  children,
  closeLabel,
  closeIcon,
  maskClosable = true,
}: {
  open: boolean;
  title: string;
  triggerRef: RefObject<HTMLElement | null>;
  id?: string;
  className?: string;
  style?: CSSProperties;
  locale?: Locale;
  onClose?: () => void;
  afterClose?: () => void;
  children: ReactNode;
  closeLabel?: string;
  closeIcon?: ReactNode;
  maskClosable?: boolean;
}) {
  const active = useViewActive();
  const locale = useLocale(localeProp);
  const scope = useId();
  const wasOpen = useRef(false);
  const contentRef = useRef<HTMLDivElement>(null);

  const finishClose = useCallback(() => {
    if (!wasOpen.current || open) {
      return;
    }
    wasOpen.current = false;
    if (active && triggerRef.current?.isConnected) {
      triggerRef.current.focus({ preventScroll: true });
    }
    afterClose?.();
  }, [active, afterClose, open, triggerRef]);

  useEffect(() => {
    if (active && open) {
      wasOpen.current = true;
    }
    if (!active) {
      finishClose();
    }
  }, [active, finishClose, open]);

  // A picker can unmount before its exit animation starts. After the commit,
  // restore its trigger only if focus fell back to the document.
  const attachContent = useCallback(
    (node: HTMLDivElement | null) => {
      const closingContent = contentRef.current;
      contentRef.current = node;
      const target = triggerRef.current;
      if (node || !closingContent || !target) return;
      queueMicrotask(() => {
        if (
          !closingContent.isConnected &&
          target.isConnected &&
          target.ownerDocument.activeElement === target.ownerDocument.body
        ) {
          target.focus({ preventScroll: true });
        }
      });
    },
    [triggerRef],
  );

  if (!active) {
    return null;
  }

  return (
    <Modal
      visible={open}
      title={<span className="ov-dialog-name">{title}</span>}
      onCancel={onClose}
      closable={!!onClose}
      footer={null}
      focusLock
      // eslint-disable-next-line jsx-a11y/no-autofocus -- Move focus into an explicitly opened dialog.
      autoFocus
      mountOnEnter
      unmountOnExit
      maskClosable={maskClosable}
      closeIcon={
        <Button
          type="text"
          size="mini"
          iconOnly
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
          aria-label={closeLabel ?? i18next.t('feedback_close_modal', '关闭')}
          icon={closeIcon ?? <IconClose style={{ display: 'block' }} />}
        />
      }
      className={className}
      style={style}
      afterClose={finishClose}
    >
      <NotificationScope locale={locale} modal={scope}>
        <div
          ref={attachContent}
          id={id}
          lang={getI18nLocale()}
          className="ov-dialog-content"
        >
          {children}
        </div>
      </NotificationScope>
    </Modal>
  );
}
