import { Tooltip } from '../../shared/primitives/tooltip/index.js';
import { Select, SelectOption } from '../../shared/primitives/select/index.js';
import { MiddleEllipsisPath } from '../../components/middle-ellipsis-path/index.js';

import type { ReactNode } from 'react';
import { useCallback, useState } from 'react';
import type { OvClient, OvRequestOptions } from '../../client/types.js';
import { IllustratedEmpty } from '../../shared/empty-state/illustrated-empty.js';
import { PreviewQueryState } from './preview-query-state.js';
import { useDashboardQuery } from '../../shared/dashboard/use-dashboard-query.js';
import { readHistoryFiles } from './preview-history-files.js';
import { PreviewHistoryFile } from './preview-history-file.js';
import type { PreviewWorkflowProps } from './preview-workflow-types.js';

export type PreviewHistoryProps = PreviewWorkflowProps & {
  canWrite: boolean;
  versioned: boolean;
  showContent: boolean;
  directory: boolean;
  loadingText: string;
  retryText: string;
  directoryFileSelector?: ReactNode;
  directoryHeader?: ReactNode;
};
export function PreviewHistory(props: PreviewHistoryProps) {
  const files = useDashboardQuery(
    useCallback(
      (client: OvClient, options: OvRequestOptions) =>
        readHistoryFiles(client, props.uri, options),
      [props.uri],
    ),
    props.requestOptions,
    props.directory,
  );
  const [selectedFile, setSelectedFile] = useState<string>();
  const file = props.directory
    ? (files.data?.find((uri) => uri === selectedFile) ?? files.data?.[0])
    : props.uri;
  const text = {
    ...props.text,
    loading: props.loadingText,
    retry: props.retryText,
  };
  return (
    <>
      {props.directory && !file ? (
        <div className="ov-file-history__body ov-file-history__directory-state">
          <PreviewQueryState query={files} text={text} />
          {files.data?.length === 0 ? (
            <IllustratedEmpty
              size="compact"
              illustration="tray"
              title={text.historyEmpty}
            />
          ) : null}
        </div>
      ) : null}
      {file ? (
        <PreviewHistoryFile
          directoryHeader={
            props.directory ? (
              <p className="ov-file-history__directory-path" title={props.uri}>
                {props.uri}
              </p>
            ) : undefined
          }
          directoryFileSelector={
            props.directory ? (
              <div className="ov-file-history__file-navigation">
                <Select<string>
                  valueTooltip={file}
                  aria-label={text.selectFile}
                  value={file ? [file] : []}
                  disabled={!files.data?.length}
                  onChange={([uri]) => setSelectedFile(uri)}
                  renderValue={() =>
                    file ? (
                      <MiddleEllipsisPath text={file} tooltipDisabled />
                    ) : null
                  }
                >
                  {files.data?.map((uri) => (
                    <Tooltip
                      key={uri}
                      content={uri}
                      placement="right"
                      delay={0}
                      shouldOpen={(node) =>
                        Boolean(node.querySelector('[data-truncated="true"]'))
                      }
                    >
                      <SelectOption label={uri} value={uri} aria-label={uri}>
                        <MiddleEllipsisPath text={uri} tooltipDisabled />
                      </SelectOption>
                    </Tooltip>
                  ))}
                </Select>
              </div>
            ) : undefined
          }
          key={file}
          {...props}
          uri={file}
          showContent={props.directory || props.showContent}
          versioned={props.directory || props.versioned}
        />
      ) : null}
    </>
  );
}
