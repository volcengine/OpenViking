/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { AdapterFactory } from "./types";

/**
 * 保留 Adapter 工厂原值，同时为 options、注册上下文与 prepare 产物提供完整类型推导。
 */
export const defineAdapter = <Options = void, Prepared = unknown>(
  factory: AdapterFactory<Options, Prepared>,
): AdapterFactory<Options, Prepared> => factory;
