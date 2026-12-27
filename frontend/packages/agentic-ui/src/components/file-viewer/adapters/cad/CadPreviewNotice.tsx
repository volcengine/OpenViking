/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { PreparedCadDocument } from "./types";
import { cadDiagnosticMessage } from "./render/messages";

export function CadPreviewNotice({
  prepared,
  native,
  english,
  description,
  className,
}: {
  prepared: PreparedCadDocument;
  native: boolean;
  english: boolean;
  description: string;
  className: string;
}) {
  const diagnostics = prepared.diagnostics;
  const missing = diagnostics.notices.filter((notice) =>
    [
      "acis-not-supported",
      "paper-space-not-rendered",
      "unsupported-graphical-entity",
    ].includes(notice.code),
  );
  const partial = diagnostics.partial || missing.length > 0;
  const title = native
    ? english
      ? "Saved thumbnail"
      : "保存时缩略图"
    : partial
      ? english
        ? "Partial geometry preview · reduced fidelity"
        : "部分几何预览 · 非高保真"
      : english
        ? "Geometry preview · reduced fidelity"
        : "几何预览 · 非高保真";
  const explanation = native
    ? english
      ? "Saved thumbnail only; it may be outdated and does not show drawing details."
      : "当前仅显示文件保存时的缩略图，可能陈旧且无法查看图纸细节。"
    : english
      ? "Fonts, fills and complex objects may differ from the original."
      : "字体、填充或复杂对象可能与原文件不一致。";
  const summary =
    description ||
    (!native && missing[0]
      ? cadDiagnosticMessage(missing[0], english)
      : explanation);
  const caption = `${title}${english ? ". " : "，"}${summary}`;
  // 已知缺失项优先展示，避免被普通诊断占满说明列表。
  const notices = [
    ...missing,
    ...diagnostics.notices.filter((notice) => !missing.includes(notice)),
  ].slice(0, 20);
  return (
    <div className={className} role="note">
      <details key={native ? "thumbnail" : "geometry"}>
        <summary className={`${className}-summary`}>
          <span className={`${className}-caption`} title={caption}>
            {caption}
          </span>
          <span className={`${className}-toggle`}>
            {english ? "Details" : "预览说明"}
          </span>
        </summary>
        <div className={`${className}-details`}>
          <p>
            {explanation}
            {!native &&
            prepared.kind === "geometry" &&
            prepared.texts.length > 0
              ? english
                ? " Text uses a substitute browser font."
                : "文字使用浏览器替代字体。"
              : null}
          </p>
          {description ? <p>{description}</p> : null}
          {prepared.kind === "geometry" ? (
            <p>
              {english
                ? `Geometry compilation: ${diagnostics.renderedEntityCount} drawn objects, ${diagnostics.skippedEntityCount} skipped objects; ${prepared.layers.length} layers. Counts do not measure fidelity.`
                : `几何解析：已绘制 ${diagnostics.renderedEntityCount} 个对象，跳过 ${diagnostics.skippedEntityCount} 个对象；${prepared.layers.length} 个图层。对象数量不代表保真度。`}
            </p>
          ) : null}
          {notices.length > 0 ? (
            <ul>
              {notices.map((notice) => (
                <li key={notice.code}>
                  {cadDiagnosticMessage(notice, english)}
                  {notice.count > 1 ? ` (${notice.count})` : ""}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </details>
    </div>
  );
}
