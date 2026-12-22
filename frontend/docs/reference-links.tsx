import { useLocation } from '@rspress/core/runtime';
import { useEffect } from 'react';

// 站内搜索和跨页链接可能命中尚未展开的示例或参数表。
export default function ReferenceLinks() {
  const { hash, key, pathname } = useLocation();
  useEffect(() => {
    if (!hash) return;
    let id: string;
    try {
      id = decodeURIComponent(hash.slice(1));
    } catch {
      return;
    }
    const reveal = () => {
      const target = document.getElementById(id);
      if (!target) return false;
      const group = target.closest<HTMLDetailsElement>(
        'details.rp-callout--details',
      );
      if (group && !group.open) {
        group.open = true;
        target.scrollIntoView({ block: 'start' });
      }
      return true;
    };
    if (reveal()) return;

    // 路由更新先于异步 MDX 挂载。只在当前页面加载期间等待目标。
    const observer = new MutationObserver(() => {
      if (reveal()) observer.disconnect();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const timer = window.setTimeout(() => observer.disconnect(), 5000);
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
    };
  }, [hash, key, pathname]);
  return null;
}
