/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { DiffAnnotation } from "./adapters/diff/types";
import type { BuiltinFileViewerAnnotation as ExistingAnnotations } from "./core/types";

/** 聚合入口拥有内置格式集合，Core 的通用注解契约保持格式无关。 */
export type BuiltinFileViewerAnnotation = ExistingAnnotations | DiffAnnotation;
