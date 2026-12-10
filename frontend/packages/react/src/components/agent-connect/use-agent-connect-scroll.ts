import { useLayoutEffect, useRef } from 'react';

export function useAgentConnectScroll(ready: boolean) {
  const listRef = useRef<HTMLUListElement>(null);
  // 列表挂载后才能找到宿主滚动容器；订阅其高度，并在列表卸载后清理。
  useLayoutEffect(() => {
    if (!ready) {
      return;
    }
    const list = listRef.current;
    if (!list) {
      return;
    }
    let host = list.parentElement;
    while (
      host &&
      host !== document.body &&
      host !== document.documentElement
    ) {
      if (
        /^(auto|scroll|hidden|overlay)$/.test(getComputedStyle(host).overflowY)
      ) {
        const scrollHost = host;
        const property = '--ov-ui-agent-connect-scroll-height';
        const updateHeight = () => {
          list.style.setProperty(property, `${scrollHost.clientHeight}px`);
        };
        updateHeight();
        const observer = new ResizeObserver(updateHeight);
        observer.observe(scrollHost);
        return () => {
          observer.disconnect();
          list.style.removeProperty(property);
        };
      }
      host = host.parentElement;
    }
  }, [ready]);
  return listRef;
}
