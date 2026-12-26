import { useEffect, useRef, useState } from 'react';
import type { VikingBotInteractionControlSlotProps } from '../../../components/viking-bot/interaction/field-types.js';
import type { CompilePickerScope } from './picker-fields.js';
import { statCompileLocation } from './directory-validation.js';
import { parseCompileUri } from './uris.js';

export function useSuggestedSkill(
  field: VikingBotInteractionControlSlotProps<string>,
  uri: string | undefined,
  scope: CompilePickerScope,
) {
  const edited = useRef(false);
  const current = useRef(field);
  current.current = field;
  const [checking, setChecking] = useState(false);
  const { client, requestOptions: options } = scope;
  const { baseUrl, apiKey, accountId, resourceId, userId, signal } =
    options ?? {};
  // A single recommendation is selected only after checking its scoped entry.
  // Cleanup cancels stale reads on scope changes or when this field unmounts.
  useEffect(() => {
    const path = uri && parseCompileUri(uri);
    if (!client || !path || edited.current || current.current.value) return;
    const request = new AbortController();
    const combined = signal
      ? AbortSignal.any([signal, request.signal])
      : request.signal;
    setChecking(true);
    void statCompileLocation(client, path, {
      baseUrl,
      apiKey,
      accountId,
      resourceId,
      userId,
      signal: combined,
    })
      .then((entry) => {
        const draft = current.current;
        if (
          !combined.aborted &&
          !edited.current &&
          !draft.value &&
          !draft.disabled &&
          entry &&
          entry.isDirectory === !path.endsWith('/SKILL.md') &&
          !['denied', 'container'].includes(entry.access)
        )
          draft.onChange(entry.uri);
      })
      .catch(() => {})
      .finally(() => {
        if (!combined.aborted) setChecking(false);
      });
    return () => request.abort();
  }, [uri, client, baseUrl, apiKey, accountId, resourceId, userId, signal]);
  return {
    checking,
    markEdited: () => {
      edited.current = true;
    },
  };
}
