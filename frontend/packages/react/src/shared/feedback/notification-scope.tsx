import { createPortal } from 'react-dom';
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createRequestErrors } from '../../client/error-events.js';
import { LocaleProvider, useLocale } from '../locale-context.js';
import type { Locale } from '../locale.js';
import {
  StackedNotification,
  type NotificationItem,
} from '../primitives/notification/stacked-notification.js';

import { getBuiltInLabels } from './built-in-labels.js';
import { NotificationScopeContext } from './notification-context.js';
import { RequestErrorFeedback } from './request-error-feedback.js';

/** One stack per owning view; nested views share it in the same language/modal. */
export function NotificationScope({
  children,
  locale: localeProp,
  isolateRequests = false,
  active = true,
  modal,
}: {
  children: ReactNode;
  locale?: Locale;
  isolateRequests?: boolean;
  active?: boolean;
  modal?: string;
}) {
  const locale = useLocale(localeProp);
  return (
    <ScopeOwner
      modal={modal}
      locale={locale}
      isolateRequests={isolateRequests}
      active={active}
    >
      {children}
    </ScopeOwner>
  );
}

function ScopeOwner({
  children,
  locale,
  isolateRequests,
  active: activeProp,
  modal: modalProp,
}: {
  children: ReactNode;
  locale: Locale;
  isolateRequests: boolean;
  active: boolean;
  modal?: string;
}) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const parent = useContext(NotificationScopeContext);
  const modal = modalProp ?? parent?.modal;
  const active = activeProp && (parent?.active ?? true);
  const [errors] = useState(() =>
    createRequestErrors(isolateRequests ? undefined : parent?.errors.reported),
  );
  const [ownModals] = useState(
    () => new Map<NonNullable<typeof modal>, typeof errors>(),
  );
  const modals = (!isolateRequests && parent?.modals) || ownModals;
  const parentModal = parent?.modal;
  // Effect necessity: request handlers may belong to the surrounding block while
  // running inside a portaled Modal. Route feedback to the open Modal's stack so
  // its actions stay within FocusLock; unregister when that Modal unmounts.
  useEffect(() => {
    if (!modal || modal === parentModal) {
      return;
    }
    modals.set(modal, errors);
    return () => {
      modals.delete(modal);
    };
  }, [errors, modal, modals, parentModal]);
  const publish = useMemo(
    () => (failure: Parameters<typeof errors.publish>[0]) => {
      const target = [...modals.values()].at(-1) ?? errors;
      target.publish(failure);
    },
    [errors, modals],
  );
  const inherit = parent?.locale === locale && parent.modal === modal;
  const dismiss = useMemo(
    () => (error: unknown) => {
      errors.dismissError(error);
      for (const target of modals.values()) {
        target.dismissError(error);
      }
    },
    [errors, modals],
  );
  const activeContainer = inherit ? parent.container : container;
  const [entries, setEntries] = useState<
    Array<{ id: string; notice: NotificationItem; onDismiss: () => void }>
  >([]);
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const registerOwnNotice = useCallback(
    (id: string, notice: NotificationItem, onDismiss: () => void) => {
      setEntries((prev) => {
        const index = prev.findIndex((entry) => entry.id === id);
        if (index === -1) {
          return [...prev, { id, notice, onDismiss }];
        }
        const next = [...prev];
        next[index] = { id, notice, onDismiss };
        return next;
      });
    },
    [],
  );
  const unregisterOwnNotice = useCallback((id: string) => {
    setEntries((prev) =>
      prev.some((entry) => entry.id === id)
        ? prev.filter((entry) => entry.id !== id)
        : prev,
    );
  }, []);
  const handleRemoveNotice = useCallback((id: string) => {
    const target = entriesRef.current.find((entry) => entry.id === id);
    setEntries((prev) => prev.filter((entry) => entry.id !== id));
    target?.onDismiss();
  }, []);
  const registerNotice = inherit ? parent.registerNotice : registerOwnNotice;
  const unregisterNotice = inherit
    ? parent.unregisterNotice
    : unregisterOwnNotice;
  const value = useMemo(
    () => ({
      active,
      container: activeContainer,
      locale,
      modal,
      errors,
      modals,
      publish,
      dismiss,
      registerNotice,
      unregisterNotice,
    }),
    [
      active,
      activeContainer,
      locale,
      modal,
      errors,
      modals,
      publish,
      dismiss,
      registerNotice,
      unregisterNotice,
    ],
  );
  const text = getBuiltInLabels();
  const stackedNotices = useMemo(
    () => entries.map((entry) => entry.notice),
    [entries],
  );
  const surface = <div ref={setContainer} className="ov-request-notices" />;
  return (
    <LocaleProvider locale={locale}>
      <NotificationScopeContext.Provider value={value}>
        {children}
        <RequestErrorFeedback errors={errors} />
        {!inherit &&
          (modal || typeof document === 'undefined'
            ? surface
            : createPortal(surface, document.body))}
        {!inherit && stackedNotices.length > 0 && (
          <StackedNotification
            locale={locale}
            container={container}
            notices={stackedNotices}
            onRemove={handleRemoveNotice}
            labels={{
              more: text.moreNotices,
              collapse: text.collapseNotices,
              close: text.closeNotification,
            }}
          />
        )}
      </NotificationScopeContext.Provider>
    </LocaleProvider>
  );
}
