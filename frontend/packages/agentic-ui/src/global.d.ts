/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
declare module "*.svg" {
  import type * as React from "react";

  export const ReactComponent: React.FC<React.SVGProps<SVGSVGElement>>;
}

declare module "*?raw" {
  const content: string;
  export default content;
}

declare module "prismjs/components/*";

declare var process: {
  env: Record<string, string | undefined>;
};
