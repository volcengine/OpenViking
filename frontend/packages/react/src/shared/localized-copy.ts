import { getI18nRevision } from '../i18n/instance.js';

/** 让没有词条变化的标签对象保持原引用，避免重启依赖它的 React 逻辑。 */
export function localizedCopy<T>(build: () => T) {
  let cached: { revision: number; copy: T } | undefined;
  return (): T => {
    const revision = getI18nRevision();
    if (cached?.revision === revision) return cached.copy;
    const copy = build();
    cached = { revision, copy };
    return copy;
  };
}
