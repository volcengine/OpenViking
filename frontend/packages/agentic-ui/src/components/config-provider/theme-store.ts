/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { ResolvedTheme } from "./interface";

export const mediaQuery = "(prefers-color-scheme: dark)";
export function systemTheme(): ResolvedTheme {
  return typeof window !== "undefined" &&
    window.matchMedia?.(mediaQuery).matches
    ? "dark"
    : "light";
}
export function hostTheme(): ResolvedTheme {
  return typeof document !== "undefined" &&
    document.body?.getAttribute("arco-theme") === "dark"
    ? "dark"
    : "light";
}
export function subscribeSystemTheme(notify: () => void) {
  if (typeof window === "undefined") return () => {};
  const media = window.matchMedia?.(mediaQuery);
  if (media?.addEventListener) media.addEventListener("change", notify);
  else media?.addListener?.(notify);
  return () => {
    if (media?.removeEventListener) media.removeEventListener("change", notify);
    else media?.removeListener?.(notify);
  };
}
const listeners = new Set<() => void>();
let observer: MutationObserver | undefined;
export function subscribeHostTheme(notify: () => void) {
  if (typeof document === "undefined" || !document.body) return () => {};
  listeners.add(notify);
  observer ??= new MutationObserver(() =>
    listeners.forEach((listener) => listener()),
  );
  observer.observe(document.body, {
    attributes: true,
    attributeFilter: ["arco-theme"],
  });
  return () => {
    listeners.delete(notify);
    if (!listeners.size) {
      observer?.disconnect();
      observer = undefined;
    }
  };
}

// 独立 React root 共用页面主题；更新已有 owner 不改变挂载顺序。
const owners = new Map<symbol, ResolvedTheme>();
let body: HTMLElement | undefined;
let originalTheme: string | null = null;
let originalScheme = "";
let originalSchemePriority = "";
let lastTheme: string | undefined;
let lastScheme: string | undefined;
function applyTheme(theme: ResolvedTheme) {
  if (!body) return;
  body.setAttribute("arco-theme", theme);
  body.style.setProperty("color-scheme", theme);
  lastTheme = theme;
  lastScheme = theme;
}
export function acquireGlobalTheme(id: symbol, theme: ResolvedTheme) {
  if (typeof document === "undefined" || !document.body) return;
  if (!owners.size) {
    body = document.body;
    originalTheme = body.getAttribute("arco-theme");
    originalScheme = body.style.getPropertyValue("color-scheme");
    originalSchemePriority = body.style.getPropertyPriority("color-scheme");
  }
  owners.set(id, theme);
  applyTheme([...owners.values()].at(-1)!);
}
export function releaseGlobalTheme(id: symbol) {
  if (!owners.delete(id) || !body) return;
  const remaining = [...owners.values()].at(-1);
  // 宿主后写入的属性不属于本库，卸载时不能用旧快照覆盖它。
  if (body.getAttribute("arco-theme") === lastTheme) {
    if (remaining) body.setAttribute("arco-theme", remaining);
    else if (originalTheme === null) body.removeAttribute("arco-theme");
    else body.setAttribute("arco-theme", originalTheme);
    lastTheme = remaining;
  }
  if (
    body.style.getPropertyValue("color-scheme") === lastScheme &&
    !body.style.getPropertyPriority("color-scheme")
  ) {
    if (remaining) body.style.setProperty("color-scheme", remaining);
    else if (originalScheme)
      body.style.setProperty(
        "color-scheme",
        originalScheme,
        originalSchemePriority,
      );
    else body.style.removeProperty("color-scheme");
    lastScheme = remaining;
  }
  if (!owners.size) {
    body = undefined;
    lastTheme = undefined;
    lastScheme = undefined;
  }
}
