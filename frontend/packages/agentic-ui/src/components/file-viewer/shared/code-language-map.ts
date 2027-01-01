/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
export const EXTENSION_LANGUAGE = {
  bash: "bash",
  c: "c",
  cc: "cpp",
  cjs: "javascript",
  cpp: "cpp",
  cs: "csharp",
  css: "css",
  dockerfile: "docker",
  go: "go",
  graphql: "graphql",
  h: "c",
  hpp: "cpp",
  htm: "markup",
  html: "markup",
  ini: "ini",
  java: "java",
  js: "javascript",
  jsx: "jsx",
  kt: "kotlin",
  less: "less",
  makefile: "makefile",
  mjs: "javascript",
  proto: "protobuf",
  py: "python",
  rb: "ruby",
  rs: "rust",
  scss: "scss",
  sh: "bash",
  sql: "sql",
  toml: "toml",
  ts: "typescript",
  tsx: "tsx",
  xml: "markup",
  yaml: "yaml",
  yml: "yaml",
  zsh: "bash",
} as const;

export type CodeFileExtension = Exclude<
  keyof typeof EXTENSION_LANGUAGE,
  "html" | "htm"
>;

export const CODE_EXTENSIONS = (
  Object.keys(EXTENSION_LANGUAGE) as (keyof typeof EXTENSION_LANGUAGE)[]
).filter((extension) => extension !== "html" && extension !== "htm");
