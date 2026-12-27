/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/** biome-ignore-all lint/correctness/useExhaustiveDependencies: <explanation> */
import { useControllableValue } from "ahooks";
import { UploadItem, UploadProps, UploadStatus } from "../interface";
import { SetStateAction, useMemo, useRef } from "react";
import { generateUID } from "../../../utils";

const processFileList = (list?: UploadItem[]): UploadItem[] => {
  if (!list?.length) return [];
  return list.map((item) => ({
    ...item,
    status: item.status ?? UploadStatus.Init,
    uid: item.uid ?? generateUID(),
  }));
};

const useFileList = (props: UploadProps) => {
  const [fileList, setFileList] = useControllableValue<UploadItem[]>(props, {
    defaultValuePropName: "defaultFileList",
    valuePropName: "fileList",
    defaultValue: [],
  });

  const mergedFileList = useMemo<UploadItem[]>(
    () => processFileList(fileList),
    [fileList],
  );

  const latestRef = useRef<UploadItem[]>(mergedFileList);
  latestRef.current = mergedFileList;

  function updateFileList(updater: SetStateAction<UploadItem[]>) {
    const next =
      typeof updater === "function"
        ? (updater as (prev: UploadItem[]) => UploadItem[])(latestRef.current)
        : updater;
    latestRef.current = next;
    setFileList(next);
  }

  function addFiles(
    files: UploadItem[],
    option?: { beforeInsertUid?: string },
  ) {
    updateFileList((prev) => {
      const next = [...prev];
      const index = next.findIndex(
        (item) => item.uid === option?.beforeInsertUid,
      );
      if (index !== -1) {
        next.splice(index, 0, ...files);
      } else {
        next.push(...files);
      }
      return next;
    });
  }

  function removeFiles(files: UploadItem[]) {
    if (!files?.length) return;
    const uids = new Set(files.map((f) => f.uid));
    updateFileList((prev) => prev.filter((item) => !uids.has(item.uid)));
  }

  function updateFileStatus(uploadItem: UploadItem) {
    updateFileList((prev) =>
      prev.map((item) =>
        item.uid === uploadItem.uid ? { ...item, ...uploadItem } : item,
      ),
    );
  }

  return {
    fileList: mergedFileList,
    updateFileList,
    addFiles,
    updateFileStatus,
    removeFiles,
  };
};

export default useFileList;
