import { useMemo, useRef } from 'react';
import type { useHitlScope } from './use-hitl-scope.js';

type Scope = ReturnType<typeof useHitlScope>;

export function useHitlActions(
  owner: Scope['owner'],
  key: string,
  client: Scope['client'],
  confirmationKey: string | undefined,
) {
  const confirmationState = useMemo(
    () => ({ owner, key, client, confirmationKey, validating: false }),
    [owner, key, client, confirmationKey],
  );
  const current = useRef(confirmationState);
  current.current = confirmationState;
  const isCurrent = () =>
    owner.active &&
    current.current.owner === owner &&
    current.current.key === key;
  /** The card's close, previous and submit actions share this guard. */
  const canAct = () => isCurrent() && !owner.locked;
  const canConfirm = () =>
    canAct() &&
    current.current === confirmationState &&
    !confirmationState.validating;
  return { canAct, canConfirm, confirmationState, current };
}
