/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useEffect, useState } from "react";

export const ENV_MEDIA_QUERY = "(max-width: 560px), (pointer: coarse)";

/** Core 注入 Adapter 的设备与交互环境能力。 */
export interface EnvCapabilities {
  /** 浏览器报告的近似设备内存 GiB；不支持时省略。 */
  deviceMemory?: number;
  /** 当前环境是否按移动端能力和阈值处理。 */
  isMobile: boolean;
}

type MediaQueryListLike = MediaQueryList & {
  addListener?: (listener: (event: MediaQueryListEvent) => void) => void;
  removeListener?: (listener: (event: MediaQueryListEvent) => void) => void;
};

const getWindow = () => {
  return typeof window === "undefined" ? undefined : window;
};

const getNavigatorDeviceMemory = () => {
  if (typeof navigator === "undefined") return undefined;
  const value = (navigator as Navigator & { deviceMemory?: number })
    .deviceMemory;
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
};

export const detectEnv = (): EnvCapabilities => {
  const currentWindow = getWindow();
  if (!currentWindow?.matchMedia) {
    return { isMobile: false };
  }
  return {
    deviceMemory: getNavigatorDeviceMemory(),
    isMobile: currentWindow.matchMedia(ENV_MEDIA_QUERY).matches,
  };
};

export const subscribeEnv = (onChange: (env: EnvCapabilities) => void) => {
  const currentWindow = getWindow();
  if (!currentWindow?.matchMedia) return () => {};
  const query = currentWindow.matchMedia(ENV_MEDIA_QUERY) as MediaQueryListLike;
  const listener = () => onChange(detectEnv());
  if (query.addEventListener) {
    query.addEventListener("change", listener);
    return () => query.removeEventListener("change", listener);
  }
  query.addListener?.(listener);
  return () => query.removeListener?.(listener);
};

export const useEnvCapabilities = () => {
  const [env, setEnv] = useState<EnvCapabilities>(() => detectEnv());

  useEffect(() => {
    const updateEnv = (next: EnvCapabilities) => {
      setEnv((current) =>
        current.isMobile === next.isMobile &&
        current.deviceMemory === next.deviceMemory
          ? current
          : next,
      );
    };
    updateEnv(detectEnv());
    return subscribeEnv(updateEnv);
  }, []);

  return env;
};
