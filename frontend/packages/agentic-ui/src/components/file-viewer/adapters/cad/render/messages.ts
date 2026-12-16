/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { CadDiagnostic } from "../types";

const englishNotices: Readonly<Record<string, string>> = {
  "linetype-approximation": "Some line types are shown as continuous lines.",
  "font-substitution":
    "CAD fonts are substituted with browser fonts; text layout may differ.",
  "hatch-pattern-approximation": "Some pattern fills are approximated.",
  "missing-external-reference":
    "An external drawing reference was not supplied.",
  "missing-block": "A referenced drawing block is missing.",
  "missing-dimension-block": "A dimension has no readable saved drawing block.",
  "unsupported-spline": "A spline could not be drawn reliably.",
  "text-alignment-approximation": "Some text alignment is approximate.",
  "mtext-layout-approximation":
    "Complex multiline text formatting is approximate.",
  "leader-approximation": "Some leader annotations are approximate.",
  "mline-approximation": "Multiline geometry is approximate.",
  "multileader-approximation": "Multileader annotations are approximate.",
  "unsupported-leader-block":
    "A leader annotation contains an unsupported block.",
  "acis-not-supported":
    "3DSOLID / BODY / REGION solid surfaces cannot be reconstructed. Only readable saved graphics can be shown; some content may be missing.",
  "proxy-approximation": "Some custom objects use approximate saved graphics.",
  "unsupported-graphical-entity":
    "Some drawing objects have no supported geometry or saved graphics.",
  "paper-space-not-rendered":
    "Paper-space layouts are not included in this model-space preview.",
  "saved-preview":
    "Geometry preview is unavailable. The saved thumbnail is shown instead.",
};

export function cadDiagnosticMessage(notice: CadDiagnostic, english: boolean) {
  return english
    ? (englishNotices[notice.code] ??
        "This drawing contains content that may not be represented accurately.")
    : notice.message;
}
