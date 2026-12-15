import { useMemo, useState } from 'react';
import type { ConversationViewProps } from './types.js';
import { useTextDraft } from '../../shared/use-text-draft.js';

export function useLocalDraft(
  props: ConversationViewProps,
  draftOwner?: object,
) {
  const { onSend, sessions, listKey } = props;
  const scope = sessions?.scopeKey;
  const session = sessions?.activeKey;
  const owner = useMemo(
    () => ({ scope, session, listKey, draftOwner }),
    [scope, session, listKey, draftOwner],
  );
  // Increment only when the identity changes, including A → B → A. Object
  // scope keys must not be stringified or used as React keys.
  const [boundary, setBoundary] = useState({ owner, revision: 0 });
  if (boundary.owner !== owner)
    setBoundary({ owner, revision: boundary.revision + 1 });
  const builtIn = onSend && props.slots?.composer == null;
  const draft = useTextDraft(
    props.draft,
    props.onDraftChange,
    builtIn ? onSend : undefined,
    owner,
  );
  if (!builtIn) return { content: props, revision: boundary.revision };
  const content: ConversationViewProps = {
    ...props,
    draft: draft.value,
    onDraftChange: draft.onChange,
    onSend:
      draft.onSubmit &&
      ((input) => {
        void draft.onSubmit?.(input);
      }),
  };
  return { content, revision: boundary.revision, failure: draft.failure };
}
