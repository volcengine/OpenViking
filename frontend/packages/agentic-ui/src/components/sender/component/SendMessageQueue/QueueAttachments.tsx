/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { Popover } from "@arco-design/web-react";
import { Paperclip } from "lucide-react";
import { useState } from "react";

import { useT } from "../../../../i18n";
import FileList from "../../../upload/component/FileList";
import { type UploadItem, UploadStatus } from "../../../upload/interface";

const ignoreFileAction = () => {};

export function QueueAttachments({
  attachments,
  prefixCls,
  interactive,
}: {
  attachments: readonly UploadItem[];
  prefixCls: string;
  interactive: boolean;
}) {
  return interactive ? (
    <AttachmentPopover attachments={attachments} prefixCls={prefixCls} />
  ) : (
    <span className={`${prefixCls}-attachments`}>
      <AttachmentCount count={attachments.length} />
    </span>
  );
}

function AttachmentCount({ count }: { count: number }) {
  return (
    <>
      <Paperclip aria-hidden />
      {count}
    </>
  );
}

function AttachmentPopover({
  attachments,
  prefixCls,
}: {
  attachments: readonly UploadItem[];
  prefixCls: string;
}) {
  const t = useT("sendMessageQueue");
  const [visible, setVisible] = useState(false);
  const [previewUid, setPreviewUid] = useState<string | null>(null);

  return (
    <Popover
      className={`${prefixCls}-attachments-popover`}
      position="top"
      trigger={["hover", "click"]}
      popupVisible={visible}
      onVisibleChange={setVisible}
      triggerProps={{
        boundaryDistance: { left: 8, right: 8 },
        clickToClose: false,
        escToClose: true,
        mouseLeaveDelay: 180,
        // 预览在独立的浮层中，移过去时保持附件列表展开。
        mouseLeaveToClose: previewUid === null,
        onClickOutside: () => setVisible(false),
      }}
      content={
        <FileList
          readonly
          displayMode="media"
          itemSize={56}
          fileList={attachments.map((file) => ({
            ...file,
            label: file.label ?? file.name ?? file.originFile?.name ?? file.uid,
            status: file.status ?? UploadStatus.Done,
          }))}
          abortFile={ignoreFileAction}
          removeFile={ignoreFileAction}
          reuploadFile={ignoreFileAction}
          onPreviewVisibleChange={(file, open) =>
            setPreviewUid((current) =>
              open ? file.uid : current === file.uid ? null : current,
            )
          }
        />
      }
    >
      <button
        type="button"
        className={`${prefixCls}-attachments`}
        aria-expanded={visible}
        aria-label={t("attachments", { count: attachments.length })}
      >
        <AttachmentCount count={attachments.length} />
      </button>
    </Popover>
  );
}
