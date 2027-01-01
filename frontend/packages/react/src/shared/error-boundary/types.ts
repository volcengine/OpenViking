import type { ComponentType } from 'react';

export interface ErrorFallbackSlotProps {
  /** Retry only the failed region or resource. */
  reset: () => void;
}
export type ErrorFallback = ComponentType<ErrorFallbackSlotProps> | null;
