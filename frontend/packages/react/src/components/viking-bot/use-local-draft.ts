import { useMemo } from 'react';
import type { VikingBotProps } from './types.js';
import { useTextDraft } from '../../shared/use-text-draft.js';

export function useLocalDraft(props: VikingBotProps) {
  const { onSend, sessions, listKey } = props;
  const scope = sessions?.scopeKey;
  const session = sessions?.activeKey;
  const owner = useMemo(
    () => ({ scope, session, listKey }),
    [scope, session, listKey],
  );
  const builtIn = onSend && props.slots?.composer == null && !props.children;
  const draft = useTextDraft(
    props.draft,
    props.onDraftChange,
    builtIn ? onSend : undefined,
    owner,
  );
  if (!builtIn) return { content: props };
  const content: VikingBotProps = {
    ...props,
    draft: draft.value,
    onDraftChange: draft.onChange,
    onSend:
      draft.onSubmit &&
      ((input) => {
        void draft.onSubmit?.(input);
      }),
  };
  return { content, failure: draft.failure };
}
