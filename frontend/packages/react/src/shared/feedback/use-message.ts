import { Message, type MessageProps } from '@arco-design/web-react';
import { useCallback, useRef } from 'react';

type MessageKind = 'error' | 'info' | 'success' | 'warning';

export function useMessage() {
  const [message, holder] = Message.useMessage();
  const current = useRef(message);
  current.current = message;
  const open = useRef(new Map<string | symbol, () => void>());

  const show = useCallback((kind: MessageKind, options: MessageProps) => {
    const key = options.id ?? Symbol();
    open.current.get(key)?.();
    const close = current.current[kind]?.({
      ...options,
      onClose: () => {
        if (open.current.get(key) === close) open.current.delete(key);
        options.onClose?.();
      },
    });
    if (close) open.current.set(key, close);
    return close;
  }, []);

  const clear = useCallback(() => {
    for (const close of open.current.values()) close();
    open.current.clear();
  }, []);

  return [show, holder, clear] as const;
}
