import type { OvClient, OvRequestOptions } from '../../client/types.js';
import type { FilePreviewTab } from '../../components/file-preview/index.js';
import type { readFile } from './fs-read-file.js';
import { loadVideoDetails } from './fs-video-details.js';
import { toPreviewError } from './fs-stat.js';

type FileResult = Awaited<ReturnType<typeof readFile>>;
type Tab = FilePreviewTab & { compileOutput?: boolean };

export function publishFilePreview(
  result: FileResult | { tab: Tab },
  client: OvClient,
  options: OvRequestOptions,
  show: (tab: Tab) => void,
  fail: (error: Error) => void,
) {
  const { signal } = options;
  const { tab } = result;
  if (
    tab.kind === 'file' &&
    'videoArtifacts' in result &&
    result.videoArtifacts
  ) {
    void loadVideoDetails(
      client,
      tab,
      result.videoArtifacts,
      options,
      show,
    ).catch(() => undefined);
  } else {
    show(tab);
  }
  if ('resolveWikiTab' in result) {
    void result.resolveWikiTab?.().then(
      (updatedTab) => {
        if (!signal?.aborted && updatedTab) {
          show(updatedTab);
        }
      },
      (cause: unknown) => {
        if (!signal?.aborted) {
          fail(toPreviewError(cause));
        }
      },
    );
  }
}
