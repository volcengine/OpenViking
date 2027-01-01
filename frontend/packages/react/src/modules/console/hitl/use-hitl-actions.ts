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
  const confirm = async (
    validate: () => Promise<void>,
    deliver: () => Promise<unknown>,
  ) => {
    if (!canConfirm()) return;
    confirmationState.validating = true;
    try {
      await validate();
    } finally {
      confirmationState.validating = false;
    }
    if (canConfirm()) await deliver();
  };
  return { canAct, canConfirm, confirm, current };
}
