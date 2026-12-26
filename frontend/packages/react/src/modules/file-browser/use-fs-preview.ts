import { previewPresentation } from './preview-presentation.js';
import { publishFilePreview } from './publish-file-preview.js';
import { getFileChangedDuringEdit } from './built-in-labels.js';
import {
  beginWorkflow,
  type Workflow,
} from '../../shared/monitoring/workflow.js';
import { useEffect, useRef, useState } from 'react';

import type { FilePreviewTab } from '../../components/file-preview/index.js';
import { resolveLabels, resolveSummaryLabels } from './file-browser-labels.js';
import { isAbort } from '../../shared/request/fs-errors.js';
import { loadingTab } from './fs-preview-loading-tab.js';
import {
  loadPreviewPayload,
  toPreviewDirectoryState,
  type PreviewDirectoryState,
} from './fs-preview-load.js';
import { abortError, toPreviewError } from './fs-stat.js';
import { useWikiSaveFeedback } from './use-wiki-save-feedback.js';
import type { UseFsPreviewOptions } from './preview-types.js';
import {
  usePreviewLookup,
  publishPreviewMetadata,
  previewDates,
} from './use-preview-lookup.js';

/**
 * 当前资源的预览页签。切换资源时旧请求被取消，已产出的页签不会覆盖新资源。
 *
 * 文件读正文，目录读概览（为空时回落到摘要）——两者都是 Markdown，交给同一个
 * 预览组件渲染。
 *
 * Preview tabs of the current resource. A stale request is cancelled when the
 * resource changes, so its tabs never overwrite the new one.
 *
 * A file reads its content and a directory reads its overview, falling back to the
 * abstract; both are Markdown and go through the same preview component.
 */
export function useFsPreview({
  client,
  uri,
  resourceType: treeType = 'file',
  listedUpdatedAt,
  listedExpiresAt,
  readDashboardHint,
  onStaleDraft,
  activeLevelKey = 'directory',
  onActiveLevelChange,
  labels = resolveSummaryLabels('en-US'),
  formatCharacterCount = resolveLabels(undefined, 'en-US').formatCharacterCount,
  openParent,
  generation = 0,
  onWikiIndexingTask,
  requestOptions,
}: UseFsPreviewOptions) {
  const staleDraftError = useRef(onStaleDraft);
  staleDraftError.current = onStaleDraft;
  const [monitoring, setMonitoring] =
    useState<Workflow<'file_browser_preview_load'>>();
  const [directory, setDirectory] = useState<PreviewDirectoryState | null>(
    null,
  );
  const [tabs, setTabs] = useState<
    (FilePreviewTab & { compileOutput?: boolean })[] | null
  >(null);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [fileReadFailed, setFileReadFailed] = useState(false);
  const [saveGeneration, setSaveGeneration] = useState(0);
  const [wikiSaveFeedback, wikiSave] = useWikiSaveFeedback(
    client,
    uri,
    requestOptions,
    onWikiIndexingTask,
  );
  const lookup = usePreviewLookup({
    client,
    uri,
    requestOptions,
    generation,
    saveGeneration,
    wikiSave,
    listedUpdatedAt,
  });
  const [stat, setStat] =
    useState<import('./use-preview-lookup.js').PreviewMetadata>();
  const [resultLookup, setResultLookup] = useState(lookup);
  const [statType, setStatType] = useState<{
    lookup: typeof lookup;
    type: 'directory' | 'file';
  }>();
  // A late tree listing that confirms fs/stat should keep the original request
  // running. A conflicting type or a new lookup still starts a fresh preview.
  const resourceType =
    statType?.lookup === lookup && statType.type === treeType
      ? 'unknown'
      : treeType;

  // useEffect 必要性：按 URI、资源类型与请求配置同步远端正文和目录摘要。
  // URI 也会由宿主属性改变，点击事件无法覆盖这些变化，渲染本身不能发请求。
  // 依赖变化与卸载中止请求并忽略过期结果。
  useEffect(() => {
    const { client, uri, wikiSave } = lookup;
    setResultLookup(lookup);
    if (resourceType !== 'unknown') setStatType(undefined);
    setDirectory(null);
    setStat(undefined);
    wikiSave.reset();
    setActiveKey(client ? uri : null);
    setError(null);
    setFileReadFailed(false);
    if (!client || !uri) {
      setTabs(null);
      return;
    }
    const controller = new AbortController();
    // 加载中也给出一个页签：外壳（页签行、路径行）因此常驻，只有正文区显示
    // 加载态。直接置 null 会让整个预览区消失再出现，切文件时闪一屏。
    //
    // A tab is present even while loading, so the shell — tab row and path row —
    // stays put and only the body shows the loading state. Setting null would make
    // the whole preview area disappear and reappear, flashing on every switch.
    setTabs([loadingTab(uri, resourceType)]);
    const { options, onStatus } = wikiSave.bind(controller.signal);
    const { signal } = options;
    const operation = beginWorkflow(
      client,
      'file_browser_preview_load',
      signal,
    );
    if (operation) operation.identity = uri;
    setMonitoring(operation);
    const api = operation?.client(client) ?? client;
    const { metadata, bodyCache } = lookup.prepareFileRead(
      api,
      uri,
      options,
      resourceType === 'unknown',
    );
    publishPreviewMetadata(lookup, metadata, signal, setStat);

    // 类型未知时先问一次 `fs/stat`。仅凭「不在已知目录集合里」就按文件处理是错的：
    // 集合只覆盖已加载的层，宿主直接传一个尚未展开过的目录 URI 时它就是空的，
    // 于是目录会被读成正文、丢掉 L0/L1 摘要。缺失的是元数据，不是「它是文件」的
    // 证据，因此先查再决定。
    // An unknown type is resolved with one `fs/stat` call first. Treating "not in the
    // known directory set" as a file is wrong: the set only covers loaded levels, so a
    // directory URI the host passes directly, before it was ever expanded, is simply
    // absent — and the directory would be read as content and lose its L0/L1 summary.
    // What is missing is metadata, not evidence that it is a file.
    let readingFile = false;
    const read = (async () => {
      const stat = resourceType === 'unknown' ? await metadata : undefined;
      const isDir = stat?.isDirectory ?? resourceType === 'directory';
      if (signal.aborted) throw abortError();
      if (resourceType === 'unknown' && stat?.isDirectory !== undefined) {
        const type = isDir ? 'directory' : 'file';
        setStatType({ lookup, type });
        setTabs([loadingTab(uri, type)]);
      }
      readingFile =
        resourceType === 'file' ||
        stat?.isDirectory === false ||
        stat?.missing === true;
      return loadPreviewPayload({
        api,
        uri,
        options,
        isDir,
        openParent,
        onSaved: () =>
          !signal.aborted && setSaveGeneration((value) => value + 1),
        onStatus,
        readDashboardHint,
        bodyCache: bodyCache ?? lookup.bodyCacheFor(uri, stat?.updatedAt),
        onStaleDraft: () =>
          staleDraftError.current?.() ?? new Error(getFileChangedDuringEdit()),
      });
    })();

    void read.then(
      (result) => {
        if (signal.aborted) return;
        if ('summary' in result && result.summary) {
          setDirectory(
            toPreviewDirectoryState(client, uri, result.summary, options),
          );
          return;
        }
        publishFilePreview(
          result,
          client,
          options,
          (tab) => setTabs([tab]),
          setError,
        );
      },
      (cause: unknown) => {
        if (isAbort(cause) || signal.aborted) return;
        operation?.fail(cause, 'protocol', signal);
        setFileReadFailed(readingFile);
        setTabs([]);
        setError(toPreviewError(cause));
      },
    );

    return () => controller.abort();
  }, [lookup, resourceType, readDashboardHint, openParent]);

  const switching = resultLookup !== lookup;
  const { previewTabs, current, level, count, summaryErrors } =
    previewPresentation({
      switching,
      uri: client ? uri : null,
      treeType,
      directory,
      labels,
      openParent,
      activeLevelKey,
      onActiveLevelChange,
      tabs,
    });
  return {
    monitoring,
    tabs: previewTabs,
    activeKey: switching ? (client ? uri : null) : activeKey,
    error: switching ? null : error,
    fileReadFailed: !switching && fileReadFailed,
    wikiSaveFeedback,
    summaryErrors,
    hasDirectorySummary: Boolean(level?.hasSummary),
    isCompileOutput: current?.key === uri && Boolean(current.compileOutput),
    footer: count === undefined ? undefined : formatCharacterCount(count),
    ...previewDates(stat, lookup, listedUpdatedAt, listedExpiresAt),
    setActiveKey,
  };
}
