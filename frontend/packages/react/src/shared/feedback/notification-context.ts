import { createContext } from 'react';
import type {
  RequestErrors,
  RequestFailure,
} from '../../client/error-events.js';
import type { Locale } from '../locale.js';
import type { NotificationItem } from '../primitives/notification/types.js';

type Scope = {
  active: boolean;
  container: HTMLElement | null;
  locale: Locale;
  modal?: string;
  errors: RequestErrors;
  modals: Map<NonNullable<Scope['modal']>, RequestErrors>;
  publish: (failure: Omit<RequestFailure, 'id'>) => void;
  dismiss: (error: unknown) => void;
  registerNotice: (
    id: string,
    notice: NotificationItem,
    onDismiss: () => void,
  ) => void;
  unregisterNotice: (id: string) => void;
};

export const NotificationScopeContext = createContext<Scope | null>(null);
