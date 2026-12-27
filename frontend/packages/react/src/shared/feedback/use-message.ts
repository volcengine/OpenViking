import {
  ConfigProvider,
  Message,
  type MessageProps,
} from '@arco-design/web-react';
import { createElement, useCallback, useContext, useRef } from 'react';

type MessageKind = 'error' | 'info' | 'success' | 'warning';

export function useMessage() {
  // One local Message instance per mounted owner keeps notices in the
  // surrounding theme and avoids a dynamically keyed holder list.
  const current = useRef<Message>(null);
  const { prefixCls, rtl } = useContext(ConfigProvider.ConfigContext);
  const holder = createElement(Message, { ref: current, prefixCls, rtl });
  const open = useRef(new Map<string | symbol, () => void>());

  const show = useCallback((kind: MessageKind, options: MessageProps) => {
    const instance = current.current;
    if (!instance) return;
    // Arco removes notices after an exit delay. Reusing the business id as
    // the physical id would let an old timer dismiss its replacement.
    const { id: key = Symbol(), ...notice } = options;
    open.current.get(key)?.();
    const id = instance.add({
      duration: 3000,
      position: 'top',
      ...notice,
      type: kind,
      onClose: () => {
        if (open.current.get(key) === close) open.current.delete(key);
        options.onClose?.();
      },
    });
    let closed = false;
    const close = () => {
      if (closed || current.current !== instance) return;
      closed = true;
      instance.remove(id);
    };
    open.current.set(key, close);
    return close;
  }, []);

  const clear = useCallback(() => {
    for (const close of open.current.values()) close();
    open.current.clear();
  }, []);

  return [show, holder, clear] as const;
}
