import { useMemo, useRef, useState } from 'react';
interface Draft {
  owner: object;
  text: string;
  pending?: boolean;
  failure?: { error: unknown };
}

/** 受控输入沿用宿主状态。未受控时按提交实例清空，重输同一串文字也算新草稿。 */
export function useTextDraft<T>(
  value: string | undefined,
  onChange: ((text: string) => void) | undefined,
  onSubmit: ((input: T) => void | Promise<void>) | undefined,
  identity?: object,
) {
  const controlled = value !== undefined;
  const owner = useMemo(
    () => ({ identity, controlled }),
    [identity, controlled],
  );
  const [draft, setDraft] = useState<Draft>({ owner, text: '' });
  const lock = useRef<object | null>(null);
  if (draft.owner !== owner) setDraft({ owner, text: '' });

  if (!onSubmit)
    return {
      value: value ?? draft.text,
      onChange: controlled ? onChange : undefined,
      onSubmit,
    };
  const send = async (input: T) => {
    if (lock.current === owner) return;
    lock.current = owner;
    const submitted: Draft = { owner, text: draft.text, pending: true };
    try {
      if (!controlled) setDraft(submitted);
      const result = onSubmit(input);
      if (controlled && !result) {
        if (draft.failure) setDraft({ owner, text: '' });
        return;
      }
      if (controlled) setDraft(submitted);
      await result;
      setDraft((current) => {
        if (current.owner !== owner) return current;
        return { owner, text: current === submitted ? '' : current.text };
      });
    } catch (error) {
      setDraft((current) =>
        current.owner === owner
          ? { owner, text: current.text, failure: { error } }
          : current,
      );
    } finally {
      if (lock.current === owner) lock.current = null;
    }
  };

  return {
    value: value ?? draft.text,
    onChange: controlled
      ? onChange
      : (text: string) => {
          setDraft((current) =>
            current.owner === owner
              ? { owner, text, pending: current.pending }
              : current,
          );
          onChange?.(text);
        },
    onSubmit: draft.pending ? undefined : send,
    failure: draft.failure,
  };
}
