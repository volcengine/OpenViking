/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { UploadItem } from "../../../../interface";

const useProcess = (file: UploadItem) => {
  const { percent } = file;
  const processPercent = Math.max(0, Math.min(100, percent ?? 0));

  const isProcessing = processPercent > 0 && processPercent < 100;
  const isProcessed = processPercent === 100;

  return {
    isProcessing,
    isProcessed,
    processPercent,
  };
};

export default useProcess;
