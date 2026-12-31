/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import clsx from "clsx";
import { useConfig } from "../../../../config-provider";
import Prism from "prismjs";
// Built-in languages auto-loaded by `import "prismjs"`: core, markup, css,
// clike, javascript. Anything else needs an explicit components/ import.
//
// Languages that depend on `clike` (auto-loaded) only require their own file.
// Languages that depend on `c` require us to import `prism-c` first; same for
// any other transitive grammar. Order matters within this list.
//
// Keep this list curated. To add an exotic language without growing the
// bundle for everyone, override the `CodeBlockHighlighter` slot at the
// MDRenderer level instead of editing this file.
import "prismjs/components/prism-markup";
import "prismjs/components/prism-css";
import "prismjs/components/prism-javascript";
import "prismjs/components/prism-jsx";
import "prismjs/components/prism-typescript";
import "prismjs/components/prism-tsx";
import "prismjs/components/prism-json";
import "prismjs/components/prism-bash";
import "prismjs/components/prism-markdown";
import "prismjs/components/prism-python";
import "prismjs/components/prism-c";
import "prismjs/components/prism-cpp";
import "prismjs/components/prism-csharp";
import "prismjs/components/prism-java";
import "prismjs/components/prism-go";
import "prismjs/components/prism-rust";
import "prismjs/components/prism-ruby";
import "prismjs/components/prism-sql";
import "prismjs/components/prism-yaml";

import type { MDRendererCodeBlockHighlighterProps } from "../../types";

/**
 * Maps user-facing fence aliases to Prism grammar keys. Add new aliases here
 * when introducing a new language so common shorthands keep working.
 */
const languageAliases: Record<string, string> = {
  ts: "typescript",
  tsx: "tsx",
  js: "javascript",
  jsx: "jsx",
  html: "markup",
  xml: "markup",
  svg: "markup",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  md: "markdown",
  py: "python",
  py3: "python",
  python3: "python",
  rs: "rust",
  golang: "go",
  rb: "ruby",
  "c++": "cpp",
  cs: "csharp",
  "c#": "csharp",
  yml: "yaml",
};

export const normalizeLanguage = (language?: string) => {
  if (!language) {
    return "plaintext";
  }

  return languageAliases[language.toLowerCase()] ?? language.toLowerCase();
};

const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const highlightCode = (code: string, language?: string) => {
  const normalized = normalizeLanguage(language);
  const grammar = Prism.languages[normalized];

  if (!grammar) {
    return escapeHtml(code);
  }

  return Prism.highlight(code, grammar, normalized);
};

/**
 * Default code-block highlighter, powered by PrismJS.
 *
 * Out of the box this renders syntax highlighting for: markup/HTML, CSS,
 * JavaScript, JSX, TypeScript, TSX, JSON, Bash, Markdown, Python, C, C++,
 * C#, Java, Go, Rust, Ruby, SQL, and YAML — including common aliases such
 * as `py`, `rs`, `golang`, `c++`, `c#`, `yml`.
 *
 * Languages outside this set fall back to escaped plain text. To add more
 * languages without paying the bundle cost for every consumer, replace this
 * slot at the `MDRenderer` level — for example, dynamic-import the Prism
 * component file you need and call `Prism.highlight` from a custom slot.
 */
export const PrismCodeBlockHighlighter = ({
  code,
  language,
  dark,
  showLineNumbers,
}: MDRendererCodeBlockHighlighterProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("markdown");

  const lineCount = showLineNumbers ? Math.max(1, code.split("\n").length) : 0;

  return (
    <pre
      className={clsx(
        `${prefixCls}__code-shell`,
        (dark ?? agenticConfig.resolvedTheme === "dark")
          ? `${prefixCls}__code-shell--dark`
          : `${prefixCls}__code-shell--light`,
        showLineNumbers && `${prefixCls}__code-shell--with-line-numbers`,
      )}
    >
      {showLineNumbers && (
        <span className={`${prefixCls}__code-line-numbers`} aria-hidden="true">
          {Array.from({ length: lineCount }, (_, i) => (
            <span key={i}>{i + 1}</span>
          ))}
        </span>
      )}
      <code
        className={clsx(
          `${prefixCls}__code-content`,
          language && `language-${normalizeLanguage(language)}`,
        )}
        data-copy-text={code}
        dangerouslySetInnerHTML={{ __html: highlightCode(code, language) }}
      />
    </pre>
  );
};

export default PrismCodeBlockHighlighter;
