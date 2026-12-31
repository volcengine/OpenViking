/// <reference path="../../../global.d.ts" />
/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
// Prism 默认入口已包含这些语法。保持同一个实例，不另建 prism-core。
const CORE_LANGUAGES = new Set(["markup", "css", "clike", "javascript"]);

// 显式路径保证构建器按语言拆分，不生成涵盖整个 components 目录的动态上下文。
const LANGUAGE_LOADERS: Record<string, () => Promise<unknown>> = {
  bash: () => import("prismjs/components/prism-bash"),
  c: () => import("prismjs/components/prism-c"),
  cpp: () => import("prismjs/components/prism-cpp"),
  csharp: () => import("prismjs/components/prism-csharp"),
  docker: () => import("prismjs/components/prism-docker"),
  go: () => import("prismjs/components/prism-go"),
  graphql: () => import("prismjs/components/prism-graphql"),
  ini: () => import("prismjs/components/prism-ini"),
  java: () => import("prismjs/components/prism-java"),
  json: () => import("prismjs/components/prism-json"),
  jsx: () => import("prismjs/components/prism-jsx"),
  kotlin: () => import("prismjs/components/prism-kotlin"),
  less: () => import("prismjs/components/prism-less"),
  makefile: () => import("prismjs/components/prism-makefile"),
  markdown: () => import("prismjs/components/prism-markdown"),
  protobuf: () => import("prismjs/components/prism-protobuf"),
  python: () => import("prismjs/components/prism-python"),
  ruby: () => import("prismjs/components/prism-ruby"),
  rust: () => import("prismjs/components/prism-rust"),
  scss: () => import("prismjs/components/prism-scss"),
  sql: () => import("prismjs/components/prism-sql"),
  toml: () => import("prismjs/components/prism-toml"),
  tsx: () => import("prismjs/components/prism-tsx"),
  typescript: () => import("prismjs/components/prism-typescript"),
  yaml: () => import("prismjs/components/prism-yaml"),
};

// 对齐 Prism 1.30 的 require 依赖；不为可选增强额外加载其他语言。
const DEPENDENCIES: Record<string, readonly string[]> = {
  c: ["clike"],
  cpp: ["c"],
  csharp: ["clike"],
  go: ["clike"],
  java: ["clike"],
  jsx: ["markup", "javascript"],
  kotlin: ["clike"],
  less: ["css"],
  markdown: ["markup"],
  protobuf: ["clike"],
  ruby: ["clike"],
  scss: ["css"],
  tsx: ["jsx", "typescript"],
  typescript: ["javascript"],
};

const SUPPORTED_LANGUAGES = new Set([
  ...CORE_LANGUAGES,
  ...Object.keys(LANGUAGE_LOADERS),
]);
const pendingLanguages = new Map<string, Promise<boolean>>();

/** 模块级 Promise 去重；失败仅降级本次预览，后续加载允许重试。 */
export const ensurePrismLanguage = (language?: string): Promise<boolean> => {
  if (!language || !SUPPORTED_LANGUAGES.has(language))
    return Promise.resolve(false);
  const pending = pendingLanguages.get(language);
  if (pending) return pending;
  const load = (async () => {
    const { default: Prism } = await import("prismjs");
    const dependencies = await Promise.all(
      (DEPENDENCIES[language] ?? []).map(ensurePrismLanguage),
    );
    if (dependencies.some((available) => !available)) return false;
    if (!Prism.languages[language]) await LANGUAGE_LOADERS[language]?.();
    return Boolean(Prism.languages[language]);
  })()
    .catch(() => false)
    .then((available) => {
      if (!available) pendingLanguages.delete(language);
      return available;
    });
  pendingLanguages.set(language, load);
  return load;
};
