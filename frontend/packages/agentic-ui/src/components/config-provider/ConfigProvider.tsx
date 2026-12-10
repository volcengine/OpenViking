/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import ArcoConfigProvider from "@arco-design/web-react/es/ConfigProvider";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import type {
  ConfigContextValue,
  ConfigProviderProps,
  ResolvedTheme,
} from "./interface";
import {
  acquireGlobalTheme,
  releaseGlobalTheme,
  hostTheme,
  subscribeHostTheme,
  subscribeSystemTheme,
  systemTheme,
} from "./theme-store";

type InternalConfig = Pick<
  ConfigContextValue,
  "prefixCls" | "theme" | "resolvedTheme"
> & { ownsTheme: boolean };
const ConfigContext = createContext<InternalConfig | null>(null);
const serverTheme = (): ResolvedTheme => "light";
const inertSubscribe = () => () => {};
const useBrowserLayoutEffect =
  typeof window === "undefined" ? useEffect : useLayoutEffect;

function htmlPopupContainer(element: Element | null | undefined): HTMLElement {
  if (!element) return document.body;
  const ElementType =
    element.ownerDocument.defaultView?.HTMLElement ?? HTMLElement;
  if (!(element instanceof ElementType))
    throw new TypeError("getPopupContainer must return an HTML element.");
  return element;
}

export function useConfig(): ConfigContextValue {
  const parent = useContext(ConfigContext);
  const arco = useContext(ArcoConfigProvider.ConfigContext);
  const host = useSyncExternalStore(
    subscribeHostTheme,
    hostTheme,
    () => parent?.resolvedTheme ?? "light",
  );
  const prefixCls = parent?.prefixCls ?? "ark-agentic";
  return useMemo(
    () => ({
      prefixCls,
      arcoPrefixCls: arco.prefixCls ?? "arco",
      theme: parent?.theme ?? host,
      resolvedTheme: host,
      getPrefixCls: (name: string, customPrefix?: string) =>
        `${customPrefix || prefixCls}-${name}`,
      // 原生 Modal/Drawer 会为内容提供更近的 Arco 容器，不能被祖先配置遮蔽。
      getPopupContainer: (trigger?: HTMLElement, target?: HTMLElement) =>
        target ??
        htmlPopupContainer(arco.getPopupContainer?.(trigger ?? document.body)),
    }),
    [prefixCls, parent?.theme, arco, host],
  );
}

export function ConfigProvider(props: ConfigProviderProps) {
  const parent = useContext(ConfigContext);
  const outerArco = useContext(ArcoConfigProvider.ConfigContext);
  const host = useSyncExternalStore(subscribeHostTheme, hostTheme, serverTheme);
  const system = useSyncExternalStore(
    props.theme === "auto" ? subscribeSystemTheme : inertSubscribe,
    systemTheme,
    serverTheme,
  );
  const prefixCls = props.prefixCls ?? parent?.prefixCls ?? "ark-agentic";
  const arcoPrefixCls = props.arcoPrefixCls ?? outerArco.prefixCls ?? "arco";
  const theme = props.theme ?? parent?.theme ?? host;
  const resolvedTheme = theme === "auto" ? system : theme;
  const controlsTheme = props.theme !== undefined;
  const owner = useRef(Symbol("agentic-page-theme"));

  useBrowserLayoutEffect(() => {
    if (controlsTheme) acquireGlobalTheme(owner.current, resolvedTheme);
  }, [controlsTheme, resolvedTheme]);
  useBrowserLayoutEffect(() => {
    if (!controlsTheme) return;
    const token = owner.current;
    return () => releaseGlobalTheme(token);
  }, [controlsTheme]);

  const getPopupContainer = useCallback(
    (trigger?: HTMLElement, target?: HTMLElement) =>
      target ??
      props.getPopupContainer?.(trigger) ??
      htmlPopupContainer(
        outerArco.getPopupContainer?.(trigger ?? document.body),
      ),
    [props.getPopupContainer, outerArco],
  );
  const value = useMemo<InternalConfig>(
    () => ({
      ownsTheme: controlsTheme || !!parent?.ownsTheme,
      prefixCls,
      theme,
      resolvedTheme,
    }),
    [controlsTheme, parent?.ownsTheme, prefixCls, theme, resolvedTheme],
  );

  if (controlsTheme && parent?.ownsTheme)
    throw new Error(
      "[Agentic ConfigProvider] theme controls the whole page. Set it on one root Provider; nested Providers must inherit the page theme.",
    );

  const componentConfig = {
    ...outerArco.componentConfig,
    ...props.arcoConfig?.componentConfig,
  };
  // 普通 Arco 弹层容器不影响原生弹窗；只继承专门配置或当前显式配置。
  const overlayContainer = (name: "Modal" | "Drawer") =>
    props.arcoConfig?.componentConfig?.[name]?.getPopupContainer ??
    (props.getPopupContainer
      ? () => getPopupContainer()
      : outerArco.componentConfig?.[name]?.getPopupContainer);
  const modalContainer = overlayContainer("Modal");
  if (modalContainer) {
    componentConfig.Modal = {
      ...componentConfig.Modal,
      getPopupContainer: modalContainer,
    };
  }
  const drawerContainer = overlayContainer("Drawer");
  if (drawerContainer) {
    componentConfig.Drawer = {
      ...componentConfig.Drawer,
      getPopupContainer: drawerContainer,
    };
  }
  return (
    <ConfigContext.Provider value={value}>
      <ArcoConfigProvider
        {...outerArco}
        {...props.arcoConfig}
        prefixCls={arcoPrefixCls}
        theme={undefined}
        getPopupContainer={getPopupContainer}
        effectGlobalNotice={props.arcoConfig?.effectGlobalNotice ?? false}
        effectGlobalModal={props.arcoConfig?.effectGlobalModal ?? false}
        componentConfig={componentConfig}
      >
        {props.children}
      </ArcoConfigProvider>
    </ConfigContext.Provider>
  );
}
