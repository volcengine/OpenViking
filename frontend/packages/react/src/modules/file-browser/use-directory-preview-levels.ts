import { useCallback, useRef, useState } from 'react';
import { resolveResourceNavigation } from './resource-navigation.js';

/** Keep link requests and manual summary selection in the same instance-local state. */
export function useDirectoryPreviewLevels(uri: string | null) {
  const [levels, setLevels] = useState<Record<string, string>>({});
  // A fragment belongs to the next visit of the target it names. It is recorded while the
  // panel is still showing the previous resource, so the request carries the target plus a
  // token that is only satisfied once that target becomes the shown one; leaving the target
  // afterwards clears it, which is what stops a later visit from replaying the scroll.
  //
  // 片段属于它所指向目标的下一次访问。记录时面板还停在原资源上，因此请求携带目标以及一个
  // 令牌——只有该目标成为当前显示项时才满足；之后离开该目标即清除，从而阻止后续访问重放。
  const [pending, setPending] = useState<{
    target: string;
    anchor: string;
    token: number;
  } | null>(null);
  // Tokens are handed out per navigation, and a target's arrival consumes its token: any
  // request recorded before that arrival is spent, and a request recorded for a target that
  // is already showing is spent by the next arrival.
  //
  // 令牌按导航发放，目标到达即消耗：到达之前记录的请求作废，而目标已显示时记录的请求
  // 由下一次到达消耗。
  const tokenRef = useRef(0);
  const shownRef = useRef<string | null>(null);
  if (shownRef.current !== uri) {
    shownRef.current = uri;
    tokenRef.current += 1;
  }
  const arrival = tokenRef.current;

  const selectLevel = useCallback((target: string, key: string) => {
    setLevels((previous) => ({ ...previous, [target]: key }));
  }, []);
  const requestUri = useCallback(
    (resource: string) => {
      const { uri: target, level } = resolveResourceNavigation(resource);
      if (level) selectLevel(target, level);
      return target;
    },
    [selectLevel],
  );
  /**
   * Replace the pending fragment. When the target is a different resource, the arrival that
   * follows is the one that should locate it; when it is the resource already shown — a
   * summary level switch inside the same file — no arrival happens, so the current token is
   * the one that will match.
   *
   * 替换待定位片段。目标若是另一个资源，紧随其后的到达应当定位它；目标就是当前已显示的
   * 资源时（同一文件内切换摘要层级）不会有新的到达，应绑定当前令牌。
   */
  const setAnchor = useCallback((target: string, anchor?: string) => {
    if (!anchor) {
      setPending(null);
      return;
    }
    const token =
      target === shownRef.current ? tokenRef.current : tokenRef.current + 1;
    setPending({ target, anchor, token });
  }, []);
  /** Drop the pending fragment once it has been located. */
  const consumeAnchor = useCallback((target: string) => {
    setPending((previous) => (previous?.target === target ? null : previous));
  }, []);
  return {
    requestUri,
    setAnchor,
    consumeAnchor,
    previewLevel: {
      activeLevelKey: uri ? levels[uri] : undefined,
      onActiveLevelChange: (key: string) => {
        if (!uri) return;
        // Re-selecting the level already showing is not a navigation: the fragment is still
        // waiting for its heading to mount, so it must survive. The effective level is the
        // recorded one, or the default the panel renders before any explicit choice.
        //
        // 重复选中当前已显示的层级不是导航：片段仍在等待标题挂载，必须保留。实际生效的
        // 层级是已记录的那个，或在任何显式选择之前面板渲染的默认层级。
        const changed = (levels[uri] ?? 'directory') !== key;
        selectLevel(uri, key);
        // Switching summary level leaves the layer the fragment was recorded for.
        //
        // 切换摘要层级即离开了片段所属的那一层。
        if (changed) setPending(null);
      },
    },
    previewAnchor:
      pending && pending.target === uri && pending.token === arrival
        ? pending.anchor
        : undefined,
  };
}
