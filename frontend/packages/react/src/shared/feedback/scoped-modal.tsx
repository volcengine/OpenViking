import { Button, Modal } from '@arco-design/web-react';
import { i18next } from '../../i18n/instance.js';
import {
  cloneElement,
  isValidElement,
  useCallback,
  type Ref,
  useEffect,
  useId,
  useRef,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react';
import { IconClose } from '@arco-design/web-react/icon/index.js';
import { useI18nRevision } from '../locale-context.js';
import { getI18nLocale } from '../../i18n/instance.js';

import { useViewActive } from '../view-activity.js';
import { NotificationScope } from './notification-scope.js';

// Arco 2.66 gives the modal div a ref and then reads element.ref in its
// transition. For this mount-on-enter, unmount-on-exit dialog the transition
// already attaches the node and Arco manages its lifetime in onEnter/onExited.
function renderModal(node: ReactNode) {
  return isValidElement<{ ref?: Ref<HTMLDivElement> }>(node) &&
    node.type === 'div'
    ? cloneElement(node, { ref: null })
    : node;
}

export function ScopedModal({
  open,
  title,
  triggerRef,
  id,
  className,
  style,
  onClose,
  afterClose,
  initialFocusRef,
  children,
  closeLabel,
  closeIcon,
  maskClosable = true,
  showTitle = false,
}: {
  open: boolean;
  title: string;
  triggerRef: RefObject<HTMLElement | null>;
  id?: string;
  className?: string;
  style?: CSSProperties;
  onClose?: () => void;
  afterClose?: () => void;
  initialFocusRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
  closeLabel?: string;
  closeIcon?: ReactNode;
  maskClosable?: boolean;
  showTitle?: boolean;
}) {
  const active = useViewActive();
  useI18nRevision();
  const scope = useId();
  const wasOpen = useRef(false);
  const previousFocus = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  const finishClose = useCallback(() => {
    if (!wasOpen.current || open) {
      return;
    }
    wasOpen.current = false;
    const previous = previousFocus.current;
    const target = previous?.isConnected ? previous : triggerRef.current;
    if (active && target?.isConnected) {
      queueMicrotask(() => target.focus({ preventScroll: true }));
    }
    afterClose?.();
  }, [active, afterClose, open, triggerRef]);

  useEffect(() => {
    if (active && open && !wasOpen.current) {
      wasOpen.current = true;
      const focused = document.activeElement;
      previousFocus.current =
        focused instanceof HTMLElement &&
        focused !== document.body &&
        !contentRef.current?.closest('.arco-modal')?.contains(focused)
          ? focused
          : null;
    }
    if (!active) {
      if (open) wasOpen.current = false;
      else finishClose();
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
      modalRender={renderModal}
      title={
        <span
          className={showTitle ? 'ov-dialog-visible-title' : 'ov-dialog-name'}
        >
          {title}
        </span>
      }
      onCancel={onClose}
      closable={!!onClose}
      footer={null}
      focusLock
      // eslint-disable-next-line jsx-a11y/no-autofocus -- Move focus into an explicitly opened dialog.
      autoFocus={!initialFocusRef}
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
      afterOpen={
        initialFocusRef
          ? () => {
              const input = initialFocusRef.current;
              const modal = input?.closest('.arco-modal-wrapper');
              if (
                input &&
                (!document.activeElement ||
                  document.activeElement === document.body ||
                  document.activeElement === modal)
              ) {
                input.focus({ preventScroll: true });
              }
            }
          : undefined
      }
      afterClose={finishClose}
    >
      <NotificationScope modal={scope}>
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
