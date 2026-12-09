/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { ReactNode } from "react";
import type { ConfigProviderProps as ArcoConfigProviderProps } from "@arco-design/web-react/es/ConfigProvider/interface";

export type Theme = "light" | "dark" | "auto";
export type ResolvedTheme = Exclude<Theme, "auto">;
export interface ConfigProviderProps {
  children?: ReactNode;
  /** 自有组件类名前缀，默认 ark-agentic；需与 Less 的 @agentic-prefix 一致。 */
  prefixCls?: string;
  /** 继承最近的 Arco Provider；运行时前缀需与主题 CSS 匹配。 */
  arcoPrefixCls?: string;
  /** 页面主题，只在一个根 Provider 上设置；嵌套 Provider 继承。SSR 宿主需输出匹配的 body[arco-theme]。 */
  theme?: Theme;
  /** 普通弹层容器；显式设置时也作为 Modal/Drawer 的默认容器，组件实例及当前 componentConfig 的专门配置优先。 */
  getPopupContainer?: (trigger?: HTMLElement) => HTMLElement;
  arcoConfig?: Omit<
    ArcoConfigProviderProps,
    "children" | "prefixCls" | "getPrefixCls" | "theme" | "getPopupContainer"
  >;
}
export interface ConfigContextValue {
  prefixCls: string;
  arcoPrefixCls: string;
  theme: Theme;
  resolvedTheme: ResolvedTheme;
  /** 生成组件前缀；customPrefix 可覆盖 Provider 的前缀。 */
  getPrefixCls: (component: string, customPrefix?: string) => string;
  getPopupContainer: (
    trigger?: HTMLElement,
    target?: HTMLElement,
  ) => HTMLElement;
}
